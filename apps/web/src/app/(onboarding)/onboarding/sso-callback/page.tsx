'use client';

import { HandleSSOCallback } from '@clerk/nextjs';
import { useRouter } from 'next/navigation';

/**
 * Google sends the player back here. Clerk finishes the sign-in (or, for a new Google
 * account, the sign-up) and we return to the email page, which swaps the Clerk session for
 * a RAISE one. Any extra step Clerk asks for also goes back there, where it is explained.
 */
export default function SsoCallbackPage() {
  const router = useRouter();
  const back = () => router.replace('/onboarding/email');
  return (
    <div className="mx-auto max-w-md px-4 py-16 text-center" role="status">
      <p className="text-body-sm text-fg-muted">Signing you in with Google…</p>
      <HandleSSOCallback navigateToApp={back} navigateToSignIn={back} navigateToSignUp={back} />
    </div>
  );
}
