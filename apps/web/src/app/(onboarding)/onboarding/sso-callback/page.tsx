'use client';

import { useEffect } from 'react';
import { HandleSSOCallback } from '@clerk/nextjs';
import { useRouter } from 'next/navigation';
import { CLERK_ENABLED, SIGN_IN_PATH } from '@/lib/sign-in';

/**
 * Google sends the player back here. Clerk finishes the sign-in (or, for a new Google
 * account, the sign-up) and we return to the email page, which swaps the Clerk session for
 * a RAISE one. Any extra step Clerk asks for also goes back there, where it is explained.
 */
export default function SsoCallbackPage() {
  // Without a Clerk key there is no ClerkProvider (and no Google sign-in) to come back from.
  return CLERK_ENABLED ? <ClerkCallback /> : <ToSignIn />;
}

function ClerkCallback() {
  const router = useRouter();
  const back = () => router.replace('/onboarding/email');
  return (
    <>
      <Status>Signing you in with Google…</Status>
      <HandleSSOCallback navigateToApp={back} navigateToSignIn={back} navigateToSignUp={back} />
    </>
  );
}

function ToSignIn() {
  const router = useRouter();
  useEffect(() => {
    router.replace(SIGN_IN_PATH);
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
