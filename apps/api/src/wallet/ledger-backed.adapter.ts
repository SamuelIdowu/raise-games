import type { Tx } from '../db/tx';
import { holdLegs, refundLegs, releaseLegs } from '../ledger/ledger.math';
import type { LedgerService } from '../ledger/ledger.service';
import type { WalletProviderPort } from './wallet-provider.port';

/**
 * Sprint 22: the ledger side every adapter shares. Stakes, settlements and reversals move
 * money between accounts inside our books only; the provider is involved when money enters
 * (deposit) or leaves (withdrawal) the platform. Subclasses add the provider's API.
 */
export abstract class LedgerBackedAdapter implements Pick<
  WalletProviderPort,
  'name' | 'hold' | 'release' | 'refund' | 'reverse'
> {
  abstract readonly name: string;

  constructor(protected readonly ledger: LedgerService) {}

  async hold(
    input: { key: string; userId: string; currency: string; amountMinor: number },
    tx: Tx,
  ): Promise<string | null> {
    if (input.amountMinor === 0) return null;
    const posted = await this.ledger.post(
      {
        idempotencyKey: input.key,
        kind: 'hold',
        currency: input.currency,
        legs: holdLegs(input.userId, input.amountMinor),
      },
      tx,
    );
    return posted.id;
  }

  async release(
    input: Parameters<WalletProviderPort['release']>[0],
    tx: Tx,
  ): Promise<string | null> {
    if (input.holds.every((h) => h.amountMinor === 0)) return null;
    const posted = await this.ledger.post(
      {
        idempotencyKey: input.key,
        kind: 'release',
        currency: input.currency,
        legs: releaseLegs(input.holds, input.winnerUserId, input.feeBps),
        reference: { type: 'match', id: input.matchId },
      },
      tx,
    );
    return posted.id;
  }

  async refund(input: Parameters<WalletProviderPort['refund']>[0], tx: Tx): Promise<string | null> {
    if (input.holds.every((h) => h.amountMinor === 0)) return null;
    const posted = await this.ledger.post(
      {
        idempotencyKey: input.key,
        kind: 'refund',
        currency: input.currency,
        legs: refundLegs(input.holds),
        reference: input.reference,
      },
      tx,
    );
    return posted.id;
  }

  async reverse(input: { key: string; transactionId: string }, tx: Tx): Promise<string> {
    return (await this.ledger.reverse(input.transactionId, input.key, tx)).id;
  }
}
