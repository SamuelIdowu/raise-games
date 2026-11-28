'use client';

import { Suspense, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth, useClerk, useSignIn, useSignUp } from '@clerk/nextjs';
import { isClerkAPIResponseError } from '@clerk/nextjs/errors';
import { ApiError, authApi, betaApi, setTokens } from '@raise/api-client';
import { Banner, Button, Input, OtpInput } from '@/components/ui';
import { CLERK_ENABLED, rememberNext } from '@/lib/sign-in';

const RESEND_SECONDS = 30;

/**
 * Email-code or Google sign-in, built on Clerk's headless hooks so it looks like the phone
 * steps. Clerk confirms who the player is; the API then issues the same RAISE session as
 * phone OTP, and the Clerk session is closed so only one exists. After that the steps are
 * the OTP flow's: consent, then username, games and game IDs.
 */
export default function EmailSignInPage() {
  if (!CLERK_ENABLED) return <ToPhone />;
  return (
    <Suspense fallback={<Status>Loading…</Status>}>
      <EmailAuth />
    </Suspense>
  );
}

type Step = 'email' | 'code';
type Mode = 'signIn' | 'signUp';

function EmailAuth() {
  const { signIn } = useSignIn();
  const { signUp } = useSignUp();
  const exchange = useRaiseSession();

  const [step, setStep] = useState<Step>('email');
  const [mode, setMode] = useState<Mode>('signIn');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [resendSeconds, setResendSeconds] = useState(0);
  const [inviteOnly, setInviteOnly] = useState(false);
  const [invite, setInvite] = useState('');

  // Email is the default sign-in, so it keeps where the player was going (`?next=`) and asks
  // for a closed-beta invite code, as the phone step does.
  useEffect(() => {
    rememberNext(window.location.search);
    betaApi
      .status()
      .then((s) => setInviteOnly(s.inviteOnly))
      .catch(() => undefined);
  }, []);

  /** The invite is redeemed by the API when the account is created (useRaiseSession). */
  const keepInvite = () => {
    if (invite.trim()) sessionStorage.setItem('onboarding_invite', invite.trim());
  };

  useEffect(() => {
    if (resendSeconds <= 0) return;
    const timer = setInterval(() => setResendSeconds((s) => s - 1), 1000);
    return () => clearInterval(timer);
  }, [resendSeconds]);

  /** Existing players get a sign-in code; a new email becomes a sign-up with the same code step. */
  const sendCode = async (event: React.FormEvent) => {
    event.preventDefault();
    setError('');
    const address = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
      setError('Enter a valid email address');
      return;
    }
    setSending(true);
    keepInvite();
    try {
      const signInAttempt = await signIn.emailCode.sendCode({ emailAddress: address });
      if (!signInAttempt.error) {
        setMode('signIn');
      } else if (firstCode(signInAttempt.error) === 'form_identifier_not_found') {
        const created = await signUp.create({ emailAddress: address });
        if (created.error) throw created.error;
        const sent = await signUp.verifications.sendEmailCode();
        if (sent.error) throw sent.error;
        setMode('signUp');
      } else {
        throw signInAttempt.error;
      }
      setCode('');
      setStep('code');
      setResendSeconds(RESEND_SECONDS);
    } catch (err) {
      setError(clerkMessage(err, 'Could not send the code. Try again.'));
    } finally {
      setSending(false);
    }
  };

  const resend = async () => {
    setError('');
    const sent =
      mode === 'signIn'
        ? await signIn.emailCode.sendCode()
        : await signUp.verifications.sendEmailCode();
    if (sent.error) {
      setError(clerkMessage(sent.error, 'Could not resend the code.'));
      return;
    }
    setCode('');
    setResendSeconds(RESEND_SECONDS);
  };

  /** A completed code check activates the Clerk session; useRaiseSession then swaps it. */
  const verify = async () => {
    setError('');
    if (!/^\d{6}$/.test(code)) {
      setError('Enter the full 6-digit code');
      return;
    }
    setVerifying(true);
    try {
      if (mode === 'signIn') {
        const checked = await signIn.emailCode.verifyCode({ code });
        if (checked.error) throw checked.error;
        if (signIn.status !== 'complete') throw new Error(INCOMPLETE);
        const done = await signIn.finalize();
        if (done.error) throw done.error;
      } else {
        const checked = await signUp.verifications.verifyEmailCode({ code });
        if (checked.error) throw checked.error;
        if (signUp.status !== 'complete') throw new Error(INCOMPLETE);
        const done = await signUp.finalize();
        if (done.error) throw done.error;
      }
    } catch (err) {
      setError(clerkMessage(err, 'That code didn’t work. Check it or request a new one.'));
      setVerifying(false);
    }
  };

  /** Google returns through /onboarding/sso-callback, which sends the player back here. */
  const withGoogle = async () => {
    setError('');
    setGoogleLoading(true);
    keepInvite();
    const started = await signIn.sso({
      strategy: 'oauth_google',
      redirectUrl: '/onboarding/email',
      redirectCallbackUrl: '/onboarding/sso-callback',
    });
    if (started.error) {
      setError(clerkMessage(started.error, 'Could not reach Google. Try again.'));
      setGoogleLoading(false);
    }
  };

  const startOver = () => {
    void signIn.reset();
    void signUp.reset();
    setStep('email');
    setCode('');
    setError('');
    setResendSeconds(0);
  };

  if (exchange.busy) return <Status>Signing you in…</Status>;
  const shownError = error || exchange.error;

  if (step === 'code') {
    return (
      <div className="mx-auto max-w-md px-4 py-8">
        <div className="text-center mb-8">
          <h1 className="font-display text-mk-h1 uppercase text-fg text-balance">
            Check your email
          </h1>
          <p className="mt-2 text-body-sm text-fg-muted">
            We sent a 6-digit code to <strong className="text-fg">{email.trim()}</strong>
          </p>
        </div>

        <OtpInput
          value={code}
          onChange={setCode}
          error={shownError || undefined}
          resendSeconds={resendSeconds}
          onResend={() => void resend()}
          autoFocus
        />

        <div className="mt-4 space-y-3">
          <Button
            fullWidth
            loading={verifying}
            onClick={() => void verify()}
            disabled={code.length !== 6}
          >
            Verify code
          </Button>
          <Button variant="ghost" fullWidth onClick={startOver}>
            Use a different email
          </Button>
        </div>

        <Banner variant="system" className="mt-4 text-sm">
          Can’t find it? Check your spam or promotions folder, or request a new code.
        </Banner>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-md px-4 py-8">
      <div className="text-center mb-8">
        <h1 className="font-display text-mk-h1 uppercase text-fg text-balance">Welcome to Raise</h1>
        <p className="mt-2 text-body-sm text-fg-muted">Sign in with Google or your email</p>
      </div>

      <div className="space-y-4">
        <Button
          type="button"
          variant="secondary"
          fullWidth
          loading={googleLoading}
          onClick={() => void withGoogle()}
        >
          <span className="inline-flex items-center gap-2">
            <GoogleMark />
            Continue with Google
          </span>
        </Button>

        <div className="flex items-center gap-3 text-caption text-fg-subtle" aria-hidden="true">
          <span className="h-px flex-1 bg-line" />
          or
          <span className="h-px flex-1 bg-line" />
        </div>

        <form onSubmit={(e) => void sendCode(e)} className="space-y-4" noValidate>
          <Input
            label="Email address"
            placeholder="you@example.com"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              setError('');
            }}
            type="email"
            inputMode="email"
            autoComplete="email"
            autoCapitalize="none"
            spellCheck={false}
            maxLength={254}
            error={shownError || undefined}
            helper="We'll email you a 6-digit code"
          />

          {inviteOnly ? (
            <Input
              label="Invite code"
              placeholder="ABCD 2345"
              value={invite}
              onChange={(e) => setInvite(e.target.value)}
              autoComplete="off"
              autoCapitalize="characters"
              helper="RAISE is in a closed beta. New players need an invite code. Already have an account? Leave this empty."
            />
          ) : null}

          {/* Clerk's bot check for new sign-ups renders here when it is needed. */}
          <div id="clerk-captcha" className="mx-auto max-w-[300px]" />

          <Banner variant="system" className="text-sm">
            By continuing, you agree to our Terms of Service and Privacy Policy.
          </Banner>

          <Button type="submit" fullWidth loading={sending}>
            Send code
          </Button>
        </form>
      </div>

      <p className="mt-6 text-center text-body-sm">
        {/* `next` is already saved for this tab, so the phone step returns there too. */}
        <a href="/onboarding/phone" className="font-semibold text-accent hover:underline">
          Use your phone number instead
        </a>
      </p>
    </div>
  );
}

const INCOMPLETE =
  'Sign-in needs another step that RAISE doesn’t support yet. Try Google or your phone.';

/**
 * Once Clerk has an active session, exchanges it once for a RAISE session, closes the Clerk
 * session, and continues with the same steps as the OTP page.
 */
function useRaiseSession(): { busy: boolean; error: string } {
  const { isLoaded, isSignedIn, getToken } = useAuth();
  const { signOut } = useClerk();
  const router = useRouter();
  const [error, setError] = useState('');
  const started = useRef(false);

  useEffect(() => {
    if (!isLoaded || !isSignedIn || started.current) return;
    started.current = true;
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

        // Returning players go back to where they were; new players continue sign-up.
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
        started.current = false;
        setError(raiseMessage(err));
      }
    })();
  }, [isLoaded, isSignedIn, getToken, signOut, router]);

  return { busy: Boolean(isSignedIn) && !error, error };
}

function firstCode(err: unknown): string | undefined {
  return isClerkAPIResponseError(err) ? err.errors[0]?.code : undefined;
}

/** Clerk's own wording for the first problem, or a plain fallback. */
function clerkMessage(err: unknown, fallback: string): string {
  if (isClerkAPIResponseError(err)) {
    const first = err.errors[0];
    if (first?.code === 'form_code_incorrect')
      return 'That code is incorrect. Check it and try again.';
    if (first?.code === 'verification_expired') return 'That code has expired. Request a new one.';
    return first?.longMessage ?? first?.message ?? fallback;
  }
  return err instanceof Error && err.message ? err.message : fallback;
}

function raiseMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.reason === 'invite_required' || err.reason === 'invite_invalid') {
      return `${err.message} Go back to the phone step to enter your invite code.`;
    }
    return err.message;
  }
  return err instanceof Error ? err.message : 'Sign-in failed. Try again.';
}

/** Without a Clerk key there is no email sign-in: go straight to the phone step, keeping `?next=`. */
function ToPhone() {
  const router = useRouter();
  useEffect(() => {
    router.replace('/onboarding/phone' + window.location.search);
  }, [router]);
  return <Status>Loading…</Status>;
}

function Status({ children }: { children: React.ReactNode }) {
  return (
    <div className="mx-auto max-w-md px-4 py-16 text-center" role="status">
      <p className="text-body-sm text-fg-muted">{children}</p>
    </div>
  );
}

/** Google's "G" mark, as its brand guidelines require on a Google sign-in button. */
function GoogleMark() {
  return (
    <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true" focusable="false">
      <path
        fill="#FFC107"
        d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34.1 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"
      />
      <path
        fill="#FF3D00"
        d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34.1 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"
      />
      <path
        fill="#4CAF50"
        d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"
      />
      <path
        fill="#1976D2"
        d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 38.2 44 33 44 24c0-1.3-.1-2.4-.4-3.5z"
      />
    </svg>
  );
}
