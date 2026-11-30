import {
  BadRequestException,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { z } from 'zod';
import type { LedgerService } from '../../ledger/ledger.service';
import { LedgerBackedAdapter } from '../ledger-backed.adapter';
import type {
  CallbackHeaders,
  DisburseResult,
  VerifiedCallback,
  WalletProviderPort,
} from '../wallet-provider.port';
import {
  MONNIFY,
  MONNIFY_PATHS,
  MONNIFY_SIGNATURE_HEADER,
  mapTransferStatus,
  minorToNaira,
  monnifyResponse,
  nairaToMinor,
  parseMonnifyEvent,
  verifyMonnifySignature,
} from './monnify.mapping';

export interface MonnifyConfig {
  baseUrl: string;
  apiKey: string;
  secretKey: string;
  contractCode: string;
  /** Merchant wallet account disbursements are paid from. */
  walletAccount: string;
}

/** Monnify answered and said no (a definite outcome), as opposed to a network failure. */
export class MonnifyRejection extends Error {
  constructor(
    message: string,
    readonly httpStatus: number,
    readonly responseCode: string | undefined,
  ) {
    super(message);
    this.name = 'MonnifyRejection';
  }
}

const TIMEOUT_MS = 15_000;
const BANKS_TTL_MS = 6 * 3_600_000;

const reservedAccount = z.object({
  accountName: z.string().optional(),
  accounts: z
    .array(
      z.object({
        bankName: z.string(),
        accountNumber: z.string(),
        accountName: z.string().optional(),
      }),
    )
    .min(1),
});

/**
 * Sprint 22: Monnify behind the WalletProvider port (owner decision 2026-11-28).
 *
 * - Ledger postings (holds, settlement) come from the shared base; Monnify is involved
 *   only when money enters (reserved-account payment) or leaves (disbursement).
 * - Network calls never run inside a database transaction (the services call them first,
 *   or after commit), and each has a timeout.
 * - A disbursement Monnify refuses is a definite failure; a timeout or 5xx is an unknown
 *   outcome, thrown so the withdrawal stays in processing until the callback or the
 *   status sweep settles it. The withdrawal id is the reference, so a retry cannot pay twice.
 *
 * Registered only when every MONNIFY_* setting is present, and used only where the
 * `live_wallet_provider` flag is on (ProviderRegistry).
 */
export class MonnifyAdapter extends LedgerBackedAdapter implements WalletProviderPort {
  readonly name = MONNIFY;
  private readonly logger = new Logger('MonnifyAdapter');
  private token: { value: string; expiresAt: number } | null = null;
  private banks: { at: number; list: Array<{ code: string; name: string }> } | null = null;

  constructor(
    ledger: LedgerService,
    private readonly config: MonnifyConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    super(ledger);
  }

  // ---------------------------------------------------------------- webhooks

  verifyCallback(rawBody: string, headers: CallbackHeaders): VerifiedCallback {
    if (!this.config.secretKey) throw new NotFoundException();
    const raw = headers[MONNIFY_SIGNATURE_HEADER];
    const header = Array.isArray(raw) ? raw[0] : raw;
    if (!verifyMonnifySignature(this.config.secretKey, rawBody, header)) {
      throw new UnauthorizedException('Invalid webhook signature');
    }
    let body: unknown;
    try {
      body = JSON.parse(rawBody);
      const parsed = parseMonnifyEvent(body, rawBody);
      return { ...parsed, payload: body };
    } catch {
      throw new UnauthorizedException('Malformed webhook body');
    }
  }

  // ---------------------------------------------------------------- money in

  async createDepositChannel(input: {
    reference: string;
    userId: string;
    currency: string;
    accountName: string;
    customerEmail?: string;
    bvn?: string;
    nin?: string;
  }) {
    // Idempotent: an account already reserved under this reference is returned as is.
    try {
      return this.toChannel(
        await this.call('GET', MONNIFY_PATHS.reservedAccount(input.reference)),
        input.accountName,
      );
    } catch (error) {
      if (!(error instanceof MonnifyRejection)) throw error;
    }
    const body = await this.call('POST', MONNIFY_PATHS.reserveAccount, {
      accountReference: input.reference,
      accountName: input.accountName,
      currencyCode: input.currency,
      contractCode: this.config.contractCode,
      customerEmail: input.customerEmail ?? `${input.userId}@players.raise.invalid`,
      customerName: input.accountName,
      getAllAvailableBanks: true,
      ...(input.bvn ? { bvn: input.bvn } : {}),
      ...(input.nin ? { nin: input.nin } : {}),
    });
    return this.toChannel(body, input.accountName);
  }

  private toChannel(body: unknown, fallbackName: string) {
    const r = reservedAccount.parse(body);
    const a = r.accounts[0]!;
    return {
      bankName: a.bankName,
      accountNumber: a.accountNumber,
      accountName: a.accountName ?? r.accountName ?? fallbackName,
    };
  }

  // ---------------------------------------------------------------- money out

  async resolveBankAccount(input: { bankCode: string; accountNumber: string }) {
    let raw: unknown;
    try {
      raw = await this.call(
        'GET',
        MONNIFY_PATHS.validateAccount(input.accountNumber, input.bankCode),
      );
    } catch (error) {
      // Monnify answers 404 "Invalid account details supplied" for an unknown account.
      if (error instanceof MonnifyRejection && error.httpStatus < 500) {
        throw new BadRequestException(
          'We could not find that account. Check the account number and the bank.',
        );
      }
      throw error;
    }
    const body = z.object({ accountName: z.string().min(1) }).parse(raw);
    const bank = (await this.listBanks()).find((b) => b.code === input.bankCode);
    return { accountName: body.accountName, bankName: bank?.name ?? null };
  }

  async disburse(input: {
    reference: string;
    currency: string;
    amountMinor: number;
    bankCode: string;
    accountNumber: string;
    accountName: string;
    narration: string;
  }): Promise<DisburseResult> {
    let body: unknown;
    try {
      body = await this.call('POST', MONNIFY_PATHS.disburse, {
        amount: minorToNaira(input.amountMinor),
        reference: input.reference,
        narration: input.narration,
        destinationBankCode: input.bankCode,
        destinationAccountNumber: input.accountNumber,
        destinationAccountName: input.accountName,
        currency: input.currency,
        sourceAccountNumber: this.config.walletAccount,
        async: true,
      });
    } catch (error) {
      // A 4xx refusal is final; anything else is unknown and must not be marked failed.
      if (error instanceof MonnifyRejection && error.httpStatus >= 400 && error.httpStatus < 500) {
        return { status: 'failed', providerReference: null, reason: error.message };
      }
      throw error;
    }
    const r = z
      .object({
        status: z.string().optional(),
        reference: z.string().optional(),
        transactionReference: z.string().optional(),
        transactionDescription: z.string().optional(),
      })
      .parse(body ?? {});
    return mapTransferStatus(
      r.status,
      r.transactionReference ?? r.reference ?? input.reference,
      r.transactionDescription,
    );
  }

  async disbursementStatus(reference: string): Promise<DisburseResult | { status: 'unknown' }> {
    try {
      const r = z
        .object({
          status: z.string().optional(),
          transactionReference: z.string().optional(),
          transactionDescription: z.string().optional(),
        })
        .parse(await this.call('GET', MONNIFY_PATHS.disbursementSummary(reference)));
      return mapTransferStatus(
        r.status,
        r.transactionReference ?? reference,
        r.transactionDescription,
      );
    } catch (error) {
      if (error instanceof MonnifyRejection && error.httpStatus === 404)
        return { status: 'unknown' };
      throw error;
    }
  }

  async listBanks(): Promise<Array<{ code: string; name: string }>> {
    if (this.banks && Date.now() - this.banks.at < BANKS_TTL_MS) return this.banks.list;
    const list = z
      .array(z.object({ code: z.string().min(1), name: z.string().min(1) }).passthrough())
      .parse(await this.call('GET', MONNIFY_PATHS.banks))
      .map((b) => ({ code: b.code, name: b.name }))
      .sort((a, b) => a.name.localeCompare(b.name));
    this.banks = { at: Date.now(), list };
    return list;
  }

  async walletBalance(currency: string): Promise<number> {
    if (currency !== 'NGN') return 0;
    const r = z
      .object({ availableBalance: z.union([z.number(), z.string()]) })
      .parse(await this.call('GET', MONNIFY_PATHS.walletBalance(this.config.walletAccount)));
    return nairaToMinor(r.availableBalance);
  }

  // ---------------------------------------------------------------- HTTP

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    const basic = Buffer.from(`${this.config.apiKey}:${this.config.secretKey}`).toString('base64');
    const body = z
      .object({ accessToken: z.string().min(1), expiresIn: z.number().positive() })
      .parse(await this.request('POST', MONNIFY_PATHS.login, undefined, `Basic ${basic}`));
    this.token = { value: body.accessToken, expiresAt: Date.now() + body.expiresIn * 1000 };
    return body.accessToken;
  }

  private async call(method: 'GET' | 'POST', path: string, payload?: unknown): Promise<unknown> {
    return this.request(method, path, payload, `Bearer ${await this.accessToken()}`);
  }

  /** One request; returns `responseBody`. Throws MonnifyRejection when Monnify says no. */
  private async request(
    method: 'GET' | 'POST',
    path: string,
    payload: unknown,
    authorization: string,
  ): Promise<unknown> {
    const res = await this.fetchImpl(`${this.config.baseUrl.replace(/\/$/, '')}${path}`, {
      method,
      headers: {
        Authorization: authorization,
        Accept: 'application/json',
        ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status >= 500) {
      throw new Error(`Monnify ${method} ${path.split('?')[0]} failed with HTTP ${res.status}`);
    }
    const parsed = monnifyResponse.safeParse(await res.json().catch(() => null));
    if (!parsed.success) {
      throw new Error(`Monnify ${method} ${path.split('?')[0]}: unexpected response`);
    }
    if (!parsed.data.requestSuccessful || res.status >= 400) {
      throw new MonnifyRejection(
        parsed.data.responseMessage ?? `Monnify refused the request (HTTP ${res.status})`,
        res.status >= 400 ? res.status : 400,
        parsed.data.responseCode,
      );
    }
    return parsed.data.responseBody;
  }
}
