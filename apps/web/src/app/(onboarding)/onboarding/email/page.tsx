'use client';

import { Suspense, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { SignIn, useAuth, useClerk } from '@clerk/nextjs';
import { ApiError, authApi, setTokens } from '@raise/api-client';
import { Banner, ButtonLink } from '@/components/ui';

const CLERK_ENABLED = Boolean(process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY);

/**
 * Email-code or Google sign-in. Clerk confirms who the player is; the API then issues the
 * same RAISE session as phone OTP, and the Clerk session is closed so only one exists.
 * After that the steps are the OTP flow's: consent, then username, games and game IDs.
 */
export default function EmailSignInPage() {
  if (!CLERK_ENABLED) {
    return (
      <div className="mx-auto max-w-md px-4 py-8 space-y-4">
        <Banner variant="system">Email sign-in isn’t available yet. Use your phone number.</Banner>
        <ButtonLink href="/onboarding/phone" fullWidth>
          Sign in with phone
        </ButtonLink>
      </div>
    );
  }
  return (
    <div className="mx-auto max-w-md px-4 py-8 space-y-6">
      <div className="text-center">
        <h1 className="font-display text-mk-h1 uppercase text-fg text-balance">Welcome to Raise</h1>
        <p className="mt-2 text-body-sm text-fg-muted">Sign in with your email or Google account</p>
      </div>
      <Suspense fallback={<p className="text-center text-body-sm text-fg-muted">Loading…</p>}>
        <ClerkStep />
      </Suspense>
      <p className="text-center text-body-sm">
        <a href="/onboarding/phone" className="font-semibold text-accent hover:underline">
          Use your phone number instead
        </a>
      </p>
    </div>
  );
}

function ClerkStep() {
  const { isLoaded, isSignedIn, getToken } = useAuth();
  const { signOut } = useClerk();
  const router = useRouter();
  const [error, setError] = useState('');
  const exchanging = useRef(false);

  useEffect(() => {
    if (!isLoaded || !isSignedIn || exchanging.current) return;
    exchanging.current = true;
    void (async () => {
      try {
        const token = await getToken();
        if (!token) throw new Error('Sign-in expired. Try again.');
        const invite = sessionStorage.getItem('onboarding_invite') ?? undefined;
        const data = await authApi.clerkSignIn(token, invite);
        setTokens(data.accessToken, data.refreshToken);
        sessionStorage.removeItem('onboarding_invite');
        // RAISE now holds the session; close Clerk's so there is only one to sign out of.
        await signOut({ redirectUrl: undefined }).catch(() => undefined);

        // Same next step as the OTP page: returning players go back to where they were.
        const next = sessionStorage.getItem('onboarding_next');
        sessionStorage.removeItem('onboarding_next');
        const me = await authApi.me().catch(() => null);
        router.push(
          me?.displayName
            ? '/onboarding/consent?next=' + encodeURIComponent(next ?? '/home')
            : '/onboarding/consent',
        );
      } catch (err) {
        // A refused exchange leaves no half-signed-in state behind.
        await signOut({ redirectUrl: undefined }).catch(() => undefined);
        exchanging.current = false;
        setError(signInError(err));
      }
    })();
  }, [isLoaded, isSignedIn, getToken, signOut, router]);

  if (isSignedIn && !error) {
    return <p className="text-center text-body-sm text-fg-muted">Signing you in…</p>;
  }
  return (
    <div className="space-y-4">
      {error ? (
        <div role="alert">
          <Banner variant="needs-action">{error}</Banner>
        </div>
      ) : null}
      <div className="flex justify-center">
        <SignIn routing="hash" withSignUp fallbackRedirectUrl="/onboarding/email" />
      </div>
    </div>
  );
}

function signInError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.reason === 'invite_required' || err.reason === 'invite_invalid') {
      return `${err.message} Go back to the phone step to enter your invite code.`;
    }
    return err.message;
  }
  return err instanceof Error ? err.message : 'Sign-in failed. Try again.';
}
