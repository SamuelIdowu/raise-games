/**
 * The provider wallet agrees with the books when it holds exactly what clearing says, or
 * less by no more than the withdrawals still in flight (debited by the provider when the
 * transfer starts, booked by us when it is paid). More than the books is never right.
 */
export function walletAgrees(walletMinor: number, booksMinor: number, inFlightMinor: number) {
  return walletMinor <= booksMinor && walletMinor >= booksMinor - inFlightMinor;
}
