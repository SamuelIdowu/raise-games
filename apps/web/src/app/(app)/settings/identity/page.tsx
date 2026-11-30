'use client';

import { useEffect, useState } from 'react';
import { ApiError, kycApi, type KycStatus } from '@raise/api-client';
import { Banner, Button, ButtonLink, Card, PageHeader, StatusChip } from '@/components/ui';

const TIER_LABEL: Record<string, string> = {
  tier0_unverified: 'Not verified',
  tier1_phone_verified: 'Phone verified',
  tier2_kyc: 'Identity verified',
  tier3_kyc_plus: 'Fully verified',
};

/**
 * Sprint 20: the player's identity check. A verified identity opens deposits, higher stake
 * limits and withdrawals; the legal name on it must match the bank account money goes to.
 */
export default function IdentityPage() {
  const [status, setStatus] = useState<KycStatus | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = () =>
    kycApi
      .status()
      .then((s) => {
        setStatus(s);
        setError(null);
      })
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 404) setUnavailable(true);
        else setError(e instanceof Error ? e.message : 'Could not load your identity status.');
      });
  useEffect(() => {
    void load();
  }, []);

  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      const s = await kycApi.start('tier2');
      setStatus(s);
      if (s.session?.url) window.location.assign(s.session.url);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not start the check.');
    } finally {
      setBusy(false);
    }
  };

  const verified = status?.kycStatus === 'verified';
  const ageRejected = status?.ageVerificationStatus === 'rejected';
  const inProgress = status?.session?.status === 'started';
  return (
    <div className="mx-auto flex w-full max-w-[640px] flex-col gap-4">
      <PageHeader eyebrow="Your account" title="Verify your identity" />
      {error ? <Banner variant="system">{error}</Banner> : null}
      {unavailable ? (
        <Card className="flex flex-col gap-3">
          <p className="text-body text-fg">
            Identity checks open when staked challenges arrive in your state. Challenges are free
            until then.
          </p>
          <ButtonLink href="/settings" variant="secondary">
            Back to settings
          </ButtonLink>
        </Card>
      ) : null}
      {status ? (
        <Card className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-2">
            <StatusChip
              label={TIER_LABEL[status.identityTier] ?? status.identityTier}
              variant={verified ? 'win' : 'neutral'}
              icon={verified ? 'check' : undefined}
            />
            {inProgress ? <StatusChip label="Check in progress" variant="accent" /> : null}
            {status.kycStatus === 'rejected' && !ageRejected ? (
              <StatusChip label="Last check failed" variant="dispute" />
            ) : null}
          </div>

          {verified ? (
            <p className="text-body text-fg">
              Verified as <strong>{status.verifiedName ?? 'you'}</strong>. Withdrawals go only to
              bank accounts in this name.
            </p>
          ) : ageRejected ? (
            <p className="text-body text-fg">
              Your age check did not pass, so deposits, stakes and withdrawals are not available on
              this account. Free challenges stay open.
            </p>
          ) : (
            <>
              <p className="text-body text-fg">
                To deposit, stake money or withdraw, we need to confirm who you are. You will need
                your BVN or NIN and a selfie. It takes a few minutes.
              </p>
              <ul className="list-disc pl-5 text-body-sm text-fg-muted">
                <li>Your details go to our verification partner, not to other players.</li>
                <li>Use your legal name: withdrawals only go to bank accounts in that name.</li>
                <li>You must be at least 18.</li>
              </ul>
              {inProgress ? (
                <p className="text-body-sm text-fg-muted">
                  We will tell you as soon as the result is in.
                  {status.session?.url ? ' You can reopen the check below.' : ''}
                </p>
              ) : null}
              <div>
                {inProgress && status.session?.url ? (
                  <Button onClick={() => window.location.assign(status.session!.url!)}>
                    Continue the check
                  </Button>
                ) : (
                  <Button loading={busy} disabled={inProgress} onClick={() => void start()}>
                    {status.kycStatus === 'rejected' ? 'Try again' : 'Start verification'}
                  </Button>
                )}
              </div>
            </>
          )}
        </Card>
      ) : null}
    </div>
  );
}
