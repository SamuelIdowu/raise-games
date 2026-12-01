'use client';

import { useEffect, useState } from 'react';
import { ApiError, kycApi, type KycStatus } from '@raise/api-client';
import {
  Banner,
  Button,
  ButtonLink,
  Card,
  Input,
  PageHeader,
  Select,
  StatusChip,
} from '@/components/ui';

const TIER_LABEL: Record<string, string> = {
  tier0_unverified: 'Not verified',
  tier1_phone_verified: 'Phone verified',
  tier2_kyc: 'Identity verified',
  tier3_kyc_plus: 'Fully verified',
};

const ID_TYPES = [
  { value: 'bvn', label: 'BVN (Bank Verification Number)' },
  { value: 'nin', label: 'NIN (National Identity Number)' },
];

/**
 * Sprint 20/23: the player's identity check. The player enters a BVN or NIN with their
 * legal name and date of birth; the provider (Monnify) matches them at once. A verified
 * identity opens deposits, higher stake limits and withdrawals, and its legal name must
 * match the bank accounts money goes to.
 */
export default function IdentityPage() {
  const [status, setStatus] = useState<KycStatus | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reason, setReason] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [idType, setIdType] = useState<'bvn' | 'nin'>('bvn');
  const [idNumber, setIdNumber] = useState('');
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [dateOfBirth, setDateOfBirth] = useState('');

  useEffect(() => {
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
  }, []);

  const valid =
    /^\d{11}$/.test(idNumber) &&
    firstName.trim().length >= 2 &&
    lastName.trim().length >= 2 &&
    /^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth);

  const submit = async () => {
    setBusy(true);
    setError(null);
    setReason(null);
    try {
      const r = await kycApi.verify({
        idType,
        idNumber,
        firstName: firstName.trim(),
        lastName: lastName.trim(),
        dateOfBirth,
      });
      setStatus(r);
      setReason(r.reason);
      if (r.kycStatus === 'verified') setIdNumber('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not check your identity.');
    } finally {
      setBusy(false);
    }
  };

  const verified = status?.kycStatus === 'verified';
  const ageRejected = status?.ageVerificationStatus === 'rejected';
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
                To deposit, stake money or withdraw, we confirm who you are with your BVN or NIN. It
                takes a few seconds.
              </p>
              <ul className="list-disc pl-5 text-body-sm text-fg-muted">
                <li>
                  Your number is checked with our payment partner and stored encrypted. Other
                  players never see it.
                </li>
                <li>Use your legal name exactly as on your bank or NIN record.</li>
                <li>You must be at least 18.</li>
              </ul>
              {reason ? <Banner variant="needs-action">{reason}</Banner> : null}
              <div className="flex flex-col gap-3">
                <Select
                  label="ID type"
                  value={idType}
                  onChange={(v) => setIdType(v as 'bvn' | 'nin')}
                  options={ID_TYPES}
                />
                <Input
                  label={idType === 'bvn' ? 'BVN' : 'NIN'}
                  inputMode="numeric"
                  autoComplete="off"
                  maxLength={11}
                  value={idNumber}
                  onChange={(e) => setIdNumber(e.target.value.replace(/\D/g, ''))}
                  helper="11 digits. Dial *565*0# to get your BVN."
                />
                <div className="grid gap-3 sm:grid-cols-2">
                  <Input
                    label="First name"
                    autoComplete="given-name"
                    value={firstName}
                    maxLength={60}
                    onChange={(e) => setFirstName(e.target.value)}
                  />
                  <Input
                    label="Last name"
                    autoComplete="family-name"
                    value={lastName}
                    maxLength={60}
                    onChange={(e) => setLastName(e.target.value)}
                  />
                </div>
                <Input
                  label="Date of birth"
                  type="date"
                  autoComplete="bday"
                  value={dateOfBirth}
                  onChange={(e) => setDateOfBirth(e.target.value)}
                />
                <div>
                  <Button loading={busy} disabled={!valid} onClick={() => void submit()}>
                    Verify my identity
                  </Button>
                </div>
                <p className="text-caption text-fg-muted">You can try up to 3 times a day.</p>
              </div>
            </>
          )}
        </Card>
      ) : null}
    </div>
  );
}
