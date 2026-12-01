import { z } from 'zod';
import { compareNames } from '../wallet/withdrawals.rules';
import type { KycDecision, KycSubmission } from './kyc-provider.port';

/**
 * Sprint 23: Monnify identity verification (owner decision 2026-11-29: Monnify for KYC).
 *
 * VERIFY BEFORE GO-LIVE. In the sandbox (2026-11-29) the three routes below exist (an
 * unknown /api/v1/vas path is 404) but answer HTTP 500 "There was an error processing the
 * request" with test data, so verification is likely not enabled on the sandbox account
 * or needs Monnify's test numbers. The request and response field names here are
 * assumptions from Monnify's published API and must be checked once it is enabled.
 */
export const MONNIFY_KYC_PATHS = {
  bvnMatch: '/api/v1/vas/bvn-details-match',
  ninDetails: '/api/v1/vas/nin-details',
} as const;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** 1990-01-31 → "31-Jan-1990" (the BVN-match date format). */
export function toMonnifyDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) throw new Error('Date of birth must be YYYY-MM-DD');
  return `${m[3]}-${MONTHS[Number(m[2]) - 1]}-${m[1]}`;
}

/** Monnify dates come back in several shapes; normalise to YYYY-MM-DD when we can. */
export function fromMonnifyDate(value: string | undefined | null): string | null {
  if (!value) return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const dmy = /^(\d{2})-([A-Za-z]{3})-(\d{4})$/.exec(value);
  if (dmy) {
    const month = MONTHS.findIndex((m) => m.toLowerCase() === dmy[2]!.toLowerCase()) + 1;
    if (month > 0) return `${dmy[3]}-${String(month).padStart(2, '0')}-${dmy[1]}`;
  }
  const slash = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value); // DD/MM/YYYY
  if (slash) return `${slash[3]}-${slash[2]}-${slash[1]}`;
  return null;
}

export function bvnMatchRequest(s: KycSubmission) {
  return {
    bvn: s.idNumber,
    name: `${s.firstName} ${s.lastName}`.trim(),
    dateOfBirth: toMonnifyDate(s.dateOfBirth),
    ...(s.phone ? { mobileNo: s.phone.replace(/^\+234/, '0') } : {}),
  };
}

const matchField = z.union([
  z.string(),
  z.object({ matchStatus: z.string().optional(), matchPercentage: z.number().optional() }),
]);

/** A name match passes at FULL_MATCH, or a partial match of at least this percentage. */
export const NAME_MATCH_MIN_PERCENT = 75;

const isFull = (v: unknown) => typeof v === 'string' && v.toUpperCase() === 'FULL_MATCH';

/** BVN match: the name must match and the date of birth must match exactly. */
export function decideBvnMatch(body: unknown, s: KycSubmission): KycDecision {
  const r = z
    .object({ name: matchField.optional(), dateOfBirth: matchField.optional() })
    .parse(body ?? {});
  const name = r.name;
  const nameOk =
    typeof name === 'string'
      ? isFull(name)
      : isFull(name?.matchStatus) || (name?.matchPercentage ?? 0) >= NAME_MATCH_MIN_PERCENT;
  const dob = r.dateOfBirth;
  const dobOk = typeof dob === 'string' ? isFull(dob) : isFull(dob?.matchStatus);
  if (!nameOk) {
    return {
      outcome: 'rejected',
      verifiedName: null,
      reason: 'The name does not match the one on your BVN. Use your legal name exactly.',
    };
  }
  if (!dobOk) {
    return {
      outcome: 'rejected',
      verifiedName: null,
      reason: 'The date of birth does not match the one on your BVN.',
    };
  }
  return { outcome: 'verified', verifiedName: `${s.firstName} ${s.lastName}`.trim() };
}

/** NIN details: compare the official name and date of birth with what the player entered. */
export function decideNinDetails(body: unknown, s: KycSubmission): KycDecision {
  const r = z
    .object({
      firstName: z.string().optional(),
      lastName: z.string().optional(),
      surname: z.string().optional(),
      middleName: z.string().optional(),
      dateOfBirth: z.string().optional(),
      birthDate: z.string().optional(),
    })
    .parse(body ?? {});
  const official = [r.firstName, r.middleName, r.lastName ?? r.surname].filter(Boolean).join(' ');
  if (!official) {
    return { outcome: 'rejected', verifiedName: null, reason: 'We could not find that NIN.' };
  }
  if (compareNames(official, `${s.firstName} ${s.lastName}`) !== 'match') {
    return {
      outcome: 'rejected',
      verifiedName: null,
      reason: 'The name does not match the one on your NIN. Use your legal name exactly.',
    };
  }
  if (fromMonnifyDate(r.dateOfBirth ?? r.birthDate) !== s.dateOfBirth) {
    return {
      outcome: 'rejected',
      verifiedName: null,
      reason: 'The date of birth does not match the one on your NIN.',
    };
  }
  return { outcome: 'verified', verifiedName: titleCase(official) };
}

function titleCase(name: string): string {
  return name
    .toLowerCase()
    .split(/\s+/)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(' ');
}

/** Age in whole years on `now` (the legal minimum is checked by the caller). */
export function ageOn(dateOfBirth: string, now: Date): number {
  const [y, m, d] = dateOfBirth.split('-').map(Number) as [number, number, number];
  let age = now.getUTCFullYear() - y;
  const beforeBirthday =
    now.getUTCMonth() + 1 < m || (now.getUTCMonth() + 1 === m && now.getUTCDate() < d);
  if (beforeBirthday) age--;
  return age;
}
