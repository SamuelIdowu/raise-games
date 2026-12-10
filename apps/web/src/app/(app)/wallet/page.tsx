'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import {
  ApiError,
  kycApi,
  walletApi,
  type BankAccount,
  type DepositAccount,
  type KycStatus,
  type WalletHistoryItem,
  type WalletSummary,
  type Withdrawal,
} from '@raise/api-client';
import {
  Banner,
  Button,
  ButtonLink,
  Card,
  EmptyState,
  Icon,
  Input,
  PageHeader,
  Select,
  Sheet,
  StatusChip,
  useToast,
} from '@/components/ui';
import { formatMinor, parseMajorToMinor } from '@/lib/money';
import { useNow } from '@/lib/use-now';

/**
 * Fallback bank list (CBN/NIBSS codes), used only if the provider's list cannot be loaded.
 * Sprint 22: the form loads the live list from GET /me/wallet/banks.
 */
const FALLBACK_BANKS = [
  { value: '044', label: 'Access Bank' },
  { value: '023', label: 'Citibank' },
  { value: '050', label: 'Ecobank' },
  { value: '070', label: 'Fidelity Bank' },
  { value: '011', label: 'First Bank' },
  { value: '214', label: 'FCMB' },
  { value: '058', label: 'GTBank' },
  { value: '030', label: 'Heritage Bank' },
  { value: '082', label: 'Keystone Bank' },
  { value: '50211', label: 'Kuda' },
  { value: '50515', label: 'Moniepoint' },
  { value: '999992', label: 'OPay' },
  { value: '999991', label: 'PalmPay' },
  { value: '076', label: 'Polaris Bank' },
  { value: '221', label: 'Stanbic IBTC' },
  { value: '232', label: 'Sterling Bank' },
  { value: '032', label: 'Union Bank' },
  { value: '033', label: 'UBA' },
  { value: '215', label: 'Unity Bank' },
  { value: '035', label: 'Wema Bank' },
  { value: '057', label: 'Zenith Bank' },
];

const KIND_LABEL: Record<string, string> = {
  deposit: 'Money added',
  hold: 'Stake held',
  release: 'Match settled',
  refund: 'Stake returned',
  payout: 'Winnings released',
  withdrawal_request: 'Withdrawal requested',
  withdrawal: 'Withdrawal paid',
  withdrawal_return: 'Withdrawal returned',
  reversal: 'Correction',
  adjustment: 'Adjustment',
};

const WITHDRAWAL_STATUS: Record<
  string,
  { label: string; variant: 'neutral' | 'accent' | 'win' | 'loss' | 'muted' | 'dispute' }
> = {
  requested: { label: 'Requested', variant: 'neutral' },
  review: { label: 'Being reviewed', variant: 'dispute' },
  approved: { label: 'Approved', variant: 'accent' },
  processing: { label: 'On its way', variant: 'accent' },
  paid: { label: 'Paid', variant: 'win' },
  failed: { label: 'Failed', variant: 'loss' },
  rejected: { label: 'Declined', variant: 'muted' },
  reversed: { label: 'Returned', variant: 'muted' },
};

const fmtWhen = (iso: string) =>
  new Date(iso).toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Africa/Lagos',
  });

/**
 * Sprint 21: the player's wallet (UX Flow 9): balances, money in through a personal deposit
 * account, bank accounts, withdrawals with their review states, and the full history.
 * The page says plainly when the wallet is not open in the player's state.
 */
export default function WalletPage() {
  const { toast } = useToast();
  const [summary, setSummary] = useState<WalletSummary | null>(null);
  const [kyc, setKyc] = useState<KycStatus | null>(null);
  const [closed, setClosed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<BankAccount[]>([]);
  const [withdrawals, setWithdrawals] = useState<Withdrawal[]>([]);
  const [history, setHistory] = useState<WalletHistoryItem[]>([]);
  const [historyCursor, setHistoryCursor] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [s, k, a, w, h] = await Promise.all([
        walletApi.summary(),
        kycApi.status(),
        walletApi.bankAccounts(),
        walletApi.withdrawals({ limit: 10 }),
        walletApi.history({ limit: 20 }),
      ]);
      setSummary(s);
      setKyc(k);
      setAccounts(a);
      setWithdrawals(w.items);
      setHistory(h.items);
      setHistoryCursor(h.nextCursor);
      setError(null);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) setClosed(true);
      else setError(e instanceof Error ? e.message : 'Could not load your wallet.');
    }
  }, []);
  useEffect(() => {
    // load sets state only after its fetches resolve; the rule cannot see past the await.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  const moreHistory = async () => {
    if (!historyCursor) return;
    const h = await walletApi.history({ limit: 20, cursor: historyCursor });
    setHistory((x) => [...x, ...h.items]);
    setHistoryCursor(h.nextCursor);
  };

  if (closed) {
    return (
      <div className="mx-auto flex w-full max-w-[720px] flex-col gap-4">
        <PageHeader eyebrow="Your money" title="Wallet" />
        <EmptyState
          icon="wallet"
          title="The wallet is not open in your state yet"
          description="Staked challenges and the wallet open state by state. Challenges are free until then."
        />
      </div>
    );
  }

  const verified = kyc?.kycStatus === 'verified';
  const f = (minor: number) => formatMinor(minor, summary?.currency ?? 'NGN');
  return (
    <div className="mx-auto flex w-full max-w-[880px] flex-col gap-4">
      <PageHeader eyebrow="Your money" title="Wallet" />
      {error ? <Banner variant="system">{error}</Banner> : null}

      {summary ? (
        <>
          <section aria-label="Balances" className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <Balance label="Available" value={f(summary.availableMinor)} strong />
            <Balance label="Held in matches" value={f(summary.heldMinor)} />
            <Balance label="Winnings pending" value={f(summary.pendingMinor)} />
            <Balance label="Being withdrawn" value={f(summary.withdrawingMinor)} />
          </section>
          {summary.pendingPayouts.length > 0 ? (
            <Card className="flex flex-col gap-2">
              <h2 className="eyebrow">Winnings waiting for the dispute window</h2>
              <ul className="flex flex-col gap-1 text-body-sm">
                {summary.pendingPayouts.map((p) => (
                  <li key={p.id} className="flex justify-between gap-3">
                    <Link href={`/matches/${p.matchId}`} className="text-accent hover:underline">
                      Match ··{p.matchId.slice(-6)}
                    </Link>
                    <span className="tabular text-fg">
                      {f(p.amountMinor)} · available {fmtWhen(p.releaseAfter)}
                    </span>
                  </li>
                ))}
              </ul>
            </Card>
          ) : null}
        </>
      ) : null}

      {kyc && !verified ? (
        <Banner variant="needs-action">
          Verify your identity to add money and withdraw.{' '}
          <Link href="/settings/identity" className="text-accent hover:underline">
            Start verification
          </Link>
        </Banner>
      ) : null}

      <div className="grid gap-4 md:grid-cols-2">
        <AddMoney enabled={verified} />
        <WithdrawCard
          enabled={verified}
          available={summary?.availableMinor ?? 0}
          currency={summary?.currency ?? 'NGN'}
          accounts={accounts}
          onChanged={() => void load()}
          toastError={(t, d) => toast({ title: t, description: d, variant: 'error' })}
          toastOk={(t) => toast({ title: t, variant: 'status' })}
        />
      </div>

      <Card as="section" className="flex flex-col gap-3">
        <h2 className="eyebrow">Withdrawals</h2>
        {withdrawals.length === 0 ? (
          <p className="text-body-sm text-fg-muted">No withdrawals yet.</p>
        ) : (
          <ul className="flex flex-col divide-y divide-line">
            {withdrawals.map((w) => {
              const st = WITHDRAWAL_STATUS[w.status] ?? {
                label: w.status,
                variant: 'neutral' as const,
              };
              return (
                <li key={w.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <div className="text-body-sm">
                    <p className="tabular text-fg">{formatMinor(w.amountMinor, w.currency)}</p>
                    <p className="text-caption text-fg-muted">
                      {w.destination.bankName ?? 'Bank'} ··{w.destination.accountLast4} ·{' '}
                      {fmtWhen(w.createdAt)}
                    </p>
                    {w.status === 'review' ? (
                      <p className="text-caption text-fg-muted">
                        A moderator checks larger or flagged withdrawals, usually within a day.
                      </p>
                    ) : null}
                  </div>
                  <StatusChip label={st.label} variant={st.variant} />
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      <Card as="section" className="flex flex-col gap-3">
        <h2 className="eyebrow">History</h2>
        {history.length === 0 ? (
          <p className="text-body-sm text-fg-muted">Nothing yet.</p>
        ) : (
          <ul className="flex flex-col divide-y divide-line">
            {history.map((i) => (
              <li key={i.id} className="flex items-center justify-between gap-3 py-2 text-body-sm">
                <div>
                  <p className="text-fg">{KIND_LABEL[i.kind] ?? i.kind}</p>
                  <p className="text-caption text-fg-muted">
                    {fmtWhen(i.at)} · {bucketLabel(i.bucket)}
                  </p>
                </div>
                <span className={`tabular ${i.amountMinor < 0 ? 'text-fg' : 'text-success'}`}>
                  {i.amountMinor > 0 ? '+' : ''}
                  {f(i.amountMinor)}
                </span>
              </li>
            ))}
          </ul>
        )}
        {historyCursor ? (
          <div>
            <Button variant="secondary" size="sm" onClick={() => void moreHistory()}>
              Load more
            </Button>
          </div>
        ) : null}
      </Card>

      <div className="flex flex-wrap gap-2">
        <ButtonLink href="/settings/limits" variant="secondary" arrow>
          Limits and breaks
        </ButtonLink>
        <ButtonLink href="/settings/identity" variant="ghost" arrow>
          Identity
        </ButtonLink>
      </div>
    </div>
  );
}

function bucketLabel(bucket: string) {
  return (
    { available: 'Available', held: 'Held', pending: 'Pending', withdrawing: 'Withdrawing' }[
      bucket
    ] ?? bucket
  );
}

function Balance({
  label,
  value,
  strong = false,
}: {
  label: string;
  value: string;
  strong?: boolean;
}) {
  return (
    <div className="surface-card rounded-card p-3">
      <p className="label-caps text-fg-muted">{label}</p>
      <p className={`font-display tabular ${strong ? 'text-h2 text-fg' : 'text-h3 text-fg'}`}>
        {value}
      </p>
    </div>
  );
}

/** Monnify's sandbox bank: sends practice transfers to sandbox reserved accounts. */
const MONNIFY_TEST_BANK_URL = 'https://websim.sdk.monnify.com';

function AddMoney({ enabled }: { enabled: boolean }) {
  const [account, setAccount] = useState<DepositAccount | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);

  const show = async () => {
    setBusy(true);
    setError(null);
    try {
      setAccount(await walletApi.depositAccount());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not get your deposit account.');
    } finally {
      setBusy(false);
    }
  };

  // Older API responses carry one account only.
  const accounts = account
    ? (account.accounts ?? [{ bankName: account.bankName, accountNumber: account.accountNumber }])
    : [];

  return (
    <Card as="section" className="flex flex-col gap-3">
      <h2 className="eyebrow">Add money</h2>
      {account ? (
        <>
          {account.testMode ? (
            // Tester feedback 2026-12-07: real transfers were sent to sandbox accounts.
            <Banner variant="system">
              <span className="font-semibold text-fg">Test mode.</span> This is a practice account.
              Real transfers from any bank will not arrive here and will be returned by your bank.
              Do not send real money.
              {account.provider === 'monnify' ? (
                <>
                  {' '}
                  To try a deposit, send a practice transfer to the account below from{' '}
                  <a
                    href={MONNIFY_TEST_BANK_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-semibold text-accent underline"
                  >
                    Monnify&apos;s test bank
                  </a>
                  . It reaches your wallet in a minute or two.
                </>
              ) : null}
            </Banner>
          ) : null}
          <p className="text-body-sm text-fg">
            Transfer from any bank app (OPay, PalmPay, Kuda, Moniepoint, GTBank, Access and others)
            to your personal RAISE account. Money arrives in a few minutes.
            {accounts.length > 1
              ? ' Pay into whichever bank you like; both reach your wallet.'
              : ''}
          </p>
          <ul className="flex flex-col gap-2">
            {accounts.map((a) => (
              <li
                key={`${a.bankName}-${a.accountNumber}`}
                className="rounded-card border border-line bg-raised p-3"
              >
                <dl className="grid grid-cols-[110px_1fr] gap-y-1 text-body-sm">
                  <dt className="text-fg-muted">Bank</dt>
                  <dd className="text-fg">{a.bankName}</dd>
                  <dt className="text-fg-muted">Account number</dt>
                  <dd className="flex items-center gap-2 font-mono text-fg">
                    {a.accountNumber}
                    <button
                      type="button"
                      className="min-h-8 px-1 text-caption text-accent hover:underline"
                      aria-label={`Copy ${a.bankName} account number`}
                      onClick={() => {
                        void navigator.clipboard.writeText(a.accountNumber);
                        setCopied(a.accountNumber);
                      }}
                    >
                      {copied === a.accountNumber ? 'Copied' : 'Copy'}
                    </button>
                  </dd>
                  <dt className="text-fg-muted">Account name</dt>
                  <dd className="text-fg">{account.accountName}</dd>
                </dl>
              </li>
            ))}
          </ul>
          <p className="text-caption text-fg-muted">
            This account is yours alone. Deposits count against any deposit limit you set.
          </p>
        </>
      ) : (
        <>
          <p className="text-body-sm text-fg">
            Get a bank account number that is yours alone, then transfer to it from your bank app.
          </p>
          {error ? <p className="text-body-sm text-loss">{error}</p> : null}
          <div>
            <Button loading={busy} disabled={!enabled} onClick={() => void show()}>
              Show my deposit account
            </Button>
          </div>
        </>
      )}
    </Card>
  );
}

function WithdrawCard(props: {
  enabled: boolean;
  available: number;
  currency: string;
  accounts: BankAccount[];
  onChanged: () => void;
  toastError: (title: string, description?: string) => void;
  toastOk: (title: string) => void;
}) {
  const [adding, setAdding] = useState(false);
  const [banks, setBanks] = useState(FALLBACK_BANKS);
  const [bankCode, setBankCode] = useState('058');
  useEffect(() => {
    let live = true;
    walletApi
      .banks()
      .then((list) => {
        if (live && list.length > 0) setBanks(list.map((b) => ({ value: b.code, label: b.name })));
      })
      .catch(() => undefined); // keep the fallback list
    return () => {
      live = false;
    };
  }, []);
  const [number, setNumber] = useState('');
  const [destinationId, setDestinationId] = useState<string>('');
  const [amount, setAmount] = useState('');
  const [key, setKey] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);

  const now = useNow(60_000);
  const usable = props.accounts.filter((a) => new Date(a.usableAfter).getTime() <= now);
  const chosen = props.accounts.find((a) => a.id === destinationId) ?? usable[0] ?? null;
  const amountMinor = parseMajorToMinor(amount);
  const amountError =
    amount === ''
      ? null
      : amountMinor === null
        ? 'Enter an amount like 1500 or 1500.50'
        : amountMinor > props.available
          ? `You have ${formatMinor(props.available, props.currency)} available`
          : null;

  const addAccount = async () => {
    setBusy(true);
    try {
      const a = await walletApi.addBankAccount({ bankCode, accountNumber: number });
      props.toastOk(`Saved ${a.accountName}`);
      setAdding(false);
      setNumber('');
      props.onChanged();
    } catch (e) {
      props.toastError('Could not save the account', e instanceof Error ? e.message : undefined);
    } finally {
      setBusy(false);
    }
  };

  const withdraw = async () => {
    if (!chosen || !amountMinor || amountError) return;
    setBusy(true);
    try {
      const w = await walletApi.withdraw({
        destinationId: chosen.id,
        amountMinor,
        currency: props.currency,
        idempotencyKey: key,
      });
      props.toastOk(w.status === 'review' ? 'Withdrawal sent for review' : 'Withdrawal on its way');
      setAmount('');
      setKey(crypto.randomUUID());
      props.onChanged();
    } catch (e) {
      props.toastError('Could not withdraw', e instanceof Error ? e.message : undefined);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card as="section" className="flex flex-col gap-3">
      <h2 className="eyebrow">Withdraw</h2>
      {props.accounts.length === 0 ? (
        <p className="text-body-sm text-fg">
          Add a bank account in your verified name. A new account can be used 24 hours after you add
          it.
        </p>
      ) : (
        <ul className="flex flex-col gap-1 text-body-sm">
          {props.accounts.map((a) => {
            const cooling = new Date(a.usableAfter).getTime() > now;
            return (
              <li key={a.id} className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-fg">
                  {a.bankName ?? a.bankCode} ··{a.accountLast4} · {a.accountName}
                </span>
                {cooling ? (
                  <StatusChip label={`Usable ${fmtWhen(a.usableAfter)}`} variant="muted" />
                ) : a.nameMatch === 'mismatch' ? (
                  <StatusChip label="Name differs" variant="dispute" />
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      {usable.length > 0 ? (
        <div className="flex flex-col gap-3 border-t border-line pt-3">
          {usable.length > 1 ? (
            <Select
              label="To"
              value={chosen?.id ?? ''}
              onChange={setDestinationId}
              options={usable.map((a) => ({
                value: a.id,
                label: `${a.bankName ?? a.bankCode} ··${a.accountLast4}`,
              }))}
            />
          ) : null}
          <Input
            label="Amount"
            inputMode="decimal"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            error={amountError ?? undefined}
            helper={`Available: ${formatMinor(props.available, props.currency)}`}
          />
          <div>
            <Button
              loading={busy}
              disabled={!props.enabled || !amountMinor || Boolean(amountError)}
              onClick={() => void withdraw()}
            >
              Withdraw {amountMinor ? formatMinor(amountMinor, props.currency) : ''}
            </Button>
          </div>
        </div>
      ) : null}

      <div>
        <Button
          variant="secondary"
          size="sm"
          disabled={!props.enabled}
          onClick={() => setAdding(true)}
        >
          <Icon name="plus" size={14} aria-hidden /> Add bank account
        </Button>
      </div>

      <Sheet
        open={adding}
        onClose={() => setAdding(false)}
        title="Add a bank account"
        footer={
          <Button
            loading={busy}
            disabled={!/^\d{10}$/.test(number)}
            onClick={() => void addAccount()}
          >
            Check and save
          </Button>
        }
      >
        <div className="flex flex-col gap-3">
          <Select label="Bank" value={bankCode} onChange={setBankCode} options={banks} />
          <Input
            label="Account number"
            inputMode="numeric"
            maxLength={10}
            value={number}
            onChange={(e) => setNumber(e.target.value.replace(/\D/g, ''))}
            helper="10 digits. We check the account name with your bank."
          />
          <p className="text-caption text-fg-muted">
            Withdrawals only go to accounts in the name on your verified identity. A new account can
            be used after 24 hours, to protect you if someone gets into your account.
          </p>
        </div>
      </Sheet>
    </Card>
  );
}
