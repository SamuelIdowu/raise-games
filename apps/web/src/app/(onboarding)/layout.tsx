import type { Metadata } from 'next';
import { ClerkProvider } from '@clerk/nextjs';
import { PublicShell } from '@/components/shell';

/** Sign-up steps are never search results (robots.ts also disallows them). */
export const metadata: Metadata = { robots: { index: false, follow: false } };

const CLERK_KEY = process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;

/**
 * Clerk (email-code and Google sign-in) loads only on the sign-up steps, and only when the
 * site is built with a Clerk key. The rest of the app never loads it: after sign-in the API
 * issues its own session, exactly as for phone OTP.
 */
export default function OnboardingLayout({ children }: { children: React.ReactNode }) {
  const shell = <PublicShell minimal>{children}</PublicShell>;
  if (!CLERK_KEY) return shell;
  return (
    <ClerkProvider
      publishableKey={CLERK_KEY}
      appearance={{
        variables: {
          colorPrimary: 'var(--color-accent)',
          colorBackground: 'var(--color-surface)',
          colorForeground: 'var(--color-fg)',
          colorMutedForeground: 'var(--color-fg-muted)',
          colorInput: 'var(--color-bg-subtle)',
          colorInputForeground: 'var(--color-fg)',
          colorBorder: 'var(--color-line)',
          fontFamily: 'var(--font-body)',
          borderRadius: 'var(--radius-control)',
        },
      }}
    >
      {shell}
    </ClerkProvider>
  );
}
