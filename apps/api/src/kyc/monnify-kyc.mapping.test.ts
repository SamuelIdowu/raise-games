import { describe, expect, it } from 'vitest';
import type { KycSubmission } from './kyc-provider.port';
import {
  ageOn,
  bvnMatchRequest,
  decideBvnMatch,
  decideNinDetails,
  fromMonnifyDate,
  toMonnifyDate,
} from './monnify-kyc.mapping';

const sub: KycSubmission = {
  userId: 'u1',
  level: 'tier2',
  idType: 'bvn',
  idNumber: '12345678901',
  firstName: 'Chidi',
  lastName: 'Okafor',
  dateOfBirth: '1995-03-07',
  phone: '+2348031234567',
};

describe('Monnify KYC mapping', () => {
  it('formats and reads dates in the shapes Monnify uses', () => {
    expect(toMonnifyDate('1995-03-07')).toBe('07-Mar-1995');
    expect(() => toMonnifyDate('7/3/1995')).toThrow();
    expect(fromMonnifyDate('07-Mar-1995')).toBe('1995-03-07');
    expect(fromMonnifyDate('1995-03-07T00:00:00')).toBe('1995-03-07');
    expect(fromMonnifyDate('07/03/1995')).toBe('1995-03-07');
    expect(fromMonnifyDate('garbage')).toBeNull();
  });

  it('builds the BVN match request with a local phone number', () => {
    expect(bvnMatchRequest(sub)).toEqual({
      bvn: '12345678901',
      name: 'Chidi Okafor',
      dateOfBirth: '07-Mar-1995',
      mobileNo: '08031234567',
    });
  });

  it('a BVN passes on a full (or ≥75%) name match and an exact date of birth', () => {
    expect(
      decideBvnMatch(
        { name: { matchStatus: 'FULL_MATCH', matchPercentage: 100 }, dateOfBirth: 'FULL_MATCH' },
        sub,
      ),
    ).toEqual({ outcome: 'verified', verifiedName: 'Chidi Okafor' });
    expect(
      decideBvnMatch(
        { name: { matchStatus: 'PARTIAL_MATCH', matchPercentage: 80 }, dateOfBirth: 'FULL_MATCH' },
        sub,
      ).outcome,
    ).toBe('verified');
    expect(
      decideBvnMatch(
        { name: { matchStatus: 'PARTIAL_MATCH', matchPercentage: 50 }, dateOfBirth: 'FULL_MATCH' },
        sub,
      ),
    ).toMatchObject({ outcome: 'rejected', reason: expect.stringContaining('name') });
    expect(
      decideBvnMatch({ name: { matchStatus: 'FULL_MATCH' }, dateOfBirth: 'NO_MATCH' }, sub),
    ).toMatchObject({ outcome: 'rejected', reason: expect.stringContaining('date of birth') });
    expect(decideBvnMatch({}, sub).outcome).toBe('rejected');
  });

  it('a NIN passes when the official name and date of birth match what was entered', () => {
    const nin = { ...sub, idType: 'nin' as const };
    expect(
      decideNinDetails(
        { firstName: 'CHIDI', middleName: 'EMEKA', lastName: 'OKAFOR', dateOfBirth: '1995-03-07' },
        nin,
      ),
    ).toEqual({ outcome: 'verified', verifiedName: 'Chidi Emeka Okafor' });
    expect(
      decideNinDetails({ firstName: 'ADA', lastName: 'OBI', dateOfBirth: '1995-03-07' }, nin)
        .outcome,
    ).toBe('rejected');
    expect(
      decideNinDetails({ firstName: 'CHIDI', lastName: 'OKAFOR', dateOfBirth: '1996-03-07' }, nin),
    ).toMatchObject({ outcome: 'rejected', reason: expect.stringContaining('date of birth') });
    expect(decideNinDetails({}, nin)).toMatchObject({ outcome: 'rejected' });
  });

  it('works out age in whole years, birthdays included', () => {
    const now = new Date('2026-11-30T12:00:00Z');
    expect(ageOn('2008-11-30', now)).toBe(18);
    expect(ageOn('2008-12-01', now)).toBe(17);
    expect(ageOn('1995-03-07', now)).toBe(31);
  });
});
