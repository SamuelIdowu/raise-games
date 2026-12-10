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
  ProviderCallback,
  VerifiedCallback,
  WalletProviderPort,
} from '../wallet-provider.port';
import { MonnifyClient, MonnifyRejection } from './monnify.client';
import {
  MONNIFY,
  MONNIFY_PATHS,
  MONNIFY_SIGNATURE_HEADER,
  mapTransferStatus,
  minorToNaira,
  monnifySignature,
  nairaToMinor,
  parseMonnifyEvent,
  verifyMonnifySignature,
} from './monnify.mapping';

export { MonnifyRejection };

export interface MonnifyConfig {
  baseUrl: string;
  apiKey: string;
  secretKey: string;
  contractCode: string;
  /** Merchant wallet account disbursements are paid from. */
  walletAccount: string;
}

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
  /** Reserved-account payments reach the wallet (or the bank) only at settlement. */
  readonly settlesCollections = true;
  /** Sandbox reserved accounts are not reachable from real banks. */
  get testMode(): boolean {
    return /sandbox/i.test(this.config.baseUrl);
  }
  private readonly logger = new Logger('MonnifyAdapter');
  private banks: { at: number; list: Array<{ code: string; name: string }> } | null = null;

  private readonly client: MonnifyClient;

  constructor(
    ledger: LedgerService,
    private readonly config: MonnifyConfig,
    fetchImpl: typeof fetch = fetch,
  ) {
    super(ledger);
    this.client = new MonnifyClient(config, fetchImpl);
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
      const parsed = parseMonnifyEvent(body, rawBody, this.config.walletAccount);
      return { ...parsed, payload: body };
    } catch {
      throw new UnauthorizedException('Malformed webhook body');
    }
  }

  reparseCallback(payload: unknown): ProviderCallback {
    return parseMonnifyEvent(payload, JSON.stringify(payload), this.config.walletAccount).event;
  }

  /**
   * Sandbox only: the SUCCESSFUL_TRANSACTION webhook Monnify sends for a transfer into a
   * reserved account, signed with our client secret (Monnify's bank simulator stand-in).
   */
  testDepositCallback(input: {
    channelReference: string;
    currency: string;
    amountMinor: number;
    reference: string;
  }): { rawBody: string; headers: CallbackHeaders } | null {
    if (!this.testMode || !this.config.secretKey) return null;
    const naira = minorToNaira(input.amountMinor);
    const rawBody = JSON.stringify({
      eventType: 'SUCCESSFUL_TRANSACTION',
      eventData: {
        transactionReference: `SIM|${input.reference}`,
        paymentReference: `SIM|${input.reference}`,
        amountPaid: naira,
        totalPayable: naira,
        settlementAmount: naira,
        paidOn: new Date().toISOString(),
        paymentStatus: 'PAID',
        paymentDescription: 'Simulated deposit (staging)',
        currency: input.currency,
        paymentMethod: 'ACCOUNT_TRANSFER',
        product: { type: 'RESERVED_ACCOUNT', reference: input.channelReference },
      },
    });
    return {
      rawBody,
      headers: { [MONNIFY_SIGNATURE_HEADER]: monnifySignature(this.config.secretKey, rawBody) },
    };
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
        await this.client.call('GET', MONNIFY_PATHS.reservedAccount(input.reference)),
        input.accountName,
      );
    } catch (error) {
      if (!(error instanceof MonnifyRejection)) throw error;
    }
    const body = await this.client.call('POST', MONNIFY_PATHS.reserveAccount, {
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
    const [a, ...rest] = r.accounts;
    return {
      bankName: a!.bankName,
      accountNumber: a!.accountNumber,
      accountName: a!.accountName ?? r.accountName ?? fallbackName,
      alternates: rest.map((x) => ({ bankName: x.bankName, accountNumber: x.accountNumber })),
    };
  }

  // ---------------------------------------------------------------- money out

  async resolveBankAccount(input: { bankCode: string; accountNumber: string }) {
    let raw: unknown;
    try {
      raw = await this.client.call(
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
      body = await this.client.call('POST', MONNIFY_PATHS.disburse, {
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
        // Confirmed in the sandbox: the transfer fee in naira.
        totalFee: z.union([z.number(), z.string()]).optional(),
      })
      .parse(body ?? {});
    return mapTransferStatus(
      r.status,
      r.transactionReference ?? r.reference ?? input.reference,
      r.transactionDescription,
      r.totalFee,
    );
  }

  async disbursementStatus(reference: string): Promise<DisburseResult | { status: 'unknown' }> {
    try {
      const r = z
        .object({
          status: z.string().optional(),
          transactionReference: z.string().optional(),
          transactionDescription: z.string().optional(),
          // Confirmed in the sandbox: the transfer fee in naira.
          fee: z.union([z.number(), z.string()]).optional(),
        })
        .parse(await this.client.call('GET', MONNIFY_PATHS.disbursementSummary(reference)));
      return mapTransferStatus(
        r.status,
        r.transactionReference ?? reference,
        r.transactionDescription,
        r.fee,
      );
    } catch (error) {
      if (error instanceof MonnifyRejection && error.httpStatus === 404)
        return { status: 'unknown' };
      throw error;
    }
  }

  /**
   * Two-factor approval: submit the one-time code Monnify emailed for this transfer. Monnify
   * refusing (wrong or expired code) is a 400 and nothing moved, so the admin can try again;
   * no answer is an unknown outcome, thrown as a plain Error for the status sweep to settle.
   */
  async authorizeDisbursement(reference: string, code: string): Promise<DisburseResult> {
    let body: unknown;
    try {
      body = await this.client.call('POST', MONNIFY_PATHS.authorizeDisbursement, {
        reference,
        authorizationCode: code,
      });
    } catch (error) {
      if (error instanceof MonnifyRejection && error.httpStatus < 500) {
        throw new BadRequestException(`Monnify did not accept the code: ${error.message}`);
      }
      throw error;
    }
    const r = z
      .object({
        status: z.string().optional(),
        transactionReference: z.string().optional(),
        transactionDescription: z.string().optional(),
        totalFee: z.union([z.number(), z.string()]).optional(),
      })
      .parse(body ?? {});
    return mapTransferStatus(
      r.status,
      r.transactionReference ?? reference,
      r.transactionDescription,
      r.totalFee,
    );
  }

  async resendDisbursementCode(reference: string): Promise<void> {
    try {
      await this.client.call('POST', MONNIFY_PATHS.resendDisbursementCode, { reference });
    } catch (error) {
      if (error instanceof MonnifyRejection && error.httpStatus < 500) {
        throw new BadRequestException(`Monnify could not resend the code: ${error.message}`);
      }
      throw error;
    }
  }

  async listBanks(): Promise<Array<{ code: string; name: string }>> {
    if (this.banks && Date.now() - this.banks.at < BANKS_TTL_MS) return this.banks.list;
    const list = z
      .array(z.object({ code: z.string().min(1), name: z.string().min(1) }).passthrough())
      .parse(await this.client.call('GET', MONNIFY_PATHS.banks))
      .map((b) => ({ code: b.code, name: b.name }))
      .sort((a, b) => a.name.localeCompare(b.name));
    this.banks = { at: Date.now(), list };
    return list;
  }

  async walletBalance(currency: string): Promise<number> {
    if (currency !== 'NGN') return 0;
    const r = z
      .object({ availableBalance: z.union([z.number(), z.string()]) })
      .parse(await this.client.call('GET', MONNIFY_PATHS.walletBalance(this.config.walletAccount)));
    return nairaToMinor(r.availableBalance);
  }
}
