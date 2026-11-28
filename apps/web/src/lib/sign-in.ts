/**
 * Where "Sign in" goes. Email (with Google beside it) is the default way in; phone + SMS code
 * is offered from that page. A site built without a Clerk key has no email sign-in, so it
 * falls back to the phone step.
 */
export const CLERK_ENABLED = Boolean(process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY);

export const SIGN_IN_PATH = CLERK_ENABLED ? '/onboarding/email' : '/onboarding/phone';

/** Sign-in that returns to `next` afterwards (a same-site path). */
export function signInHref(next?: string): string {
  return next ? `${SIGN_IN_PATH}?next=${encodeURIComponent(next)}` : SIGN_IN_PATH;
}

/** Keeps a `?next=` same-site path for after sign-in; ignores anything else. */
export function rememberNext(search: string): void {
  const next = new URLSearchParams(search).get('next');
  if (next && next.startsWith('/') && !next.startsWith('//')) {
    sessionStorage.setItem('onboarding_next', next);
  }
}
