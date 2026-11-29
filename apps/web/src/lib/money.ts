/**
 * Money on screen (Sprint 19). The API always sends integer minor units plus an ISO 4217
 * code; floats never touch storage. These helpers only format and parse for display.
 */

/** 150000 NGN → "₦1,500.00"; other codes → "1,500.00 XAB". */
export function formatMinor(minor: number, currency = 'NGN'): string {
  const sign = minor < 0 ? '−' : '';
  const major = (Math.abs(minor) / 100).toLocaleString('en-NG', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return currency === 'NGN' ? `${sign}₦${major}` : `${sign}${major} ${currency}`;
}

/**
 * "1,500.50" → 150050. Returns null for anything that is not a non-negative amount with at
 * most two decimals, so a typo never becomes a different number.
 */
export function parseMajorToMinor(input: string): number | null {
  const clean = input.replace(/[,\s₦]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(clean)) return null;
  const [whole, frac = ''] = clean.split('.');
  const minor = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  return Number.isSafeInteger(minor) ? minor : null;
}

/** Minor units → the plain major-unit string an input field shows ("1500.5" → "1500.50"). */
export function minorToInput(minor: number): string {
  return `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, '0')}`;
}

/** Basis points → "5%" / "2.5%". */
export function formatBps(bps: number | null | undefined): string {
  if (bps === null || bps === undefined) return 'Not set';
  return `${(bps / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 })}%`;
}
