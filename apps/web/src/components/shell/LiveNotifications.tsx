'use client';

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { notificationsApi, type NotificationType } from '@raise/api-client';
import { Banner, Button, useToast } from '@/components/ui';
import { useBadges } from '@/lib/badges';
import { currentSubscription, enablePush, pushSupport } from '@/lib/push';

/** Message notifications have their own unread badges; toasting each one would be noise. */
const QUIET_TYPES = new Set<NotificationType>(['new_message', 'new_direct_message']);

const PROMPT_DISMISSED_KEY = 'raise.pushPrompt.dismissedAt';
/** Ask again at most once a week after "Not now". */
const PROMPT_SNOOZE_MS = 7 * 24 * 60 * 60_000;

// ---------------------------------------------------------------- push prompt store

let promptWanted = false;
const promptListeners = new Set<() => void>();

/** Every change goes through here so useSyncExternalStore sees it. */
function setPromptWanted(value: boolean) {
  if (promptWanted === value) return;
  promptWanted = value;
  promptListeners.forEach((l) => l());
}

/**
 * Ask the player to turn on push (tester feedback 2026-12-07: nobody knew a challenge had
 * come in or been accepted). Called after a challenge is posted or one arrives. Shown only
 * where push works, is not on yet, and was not dismissed this week.
 */
export function offerPushNotifications() {
  if (typeof window === 'undefined' || promptWanted) return;
  const dismissed = Number(window.localStorage.getItem(PROMPT_DISMISSED_KEY) ?? 0);
  if (Date.now() - dismissed < PROMPT_SNOOZE_MS) return;
  setPromptWanted(true);
}

function usePromptWanted(): boolean {
  return useSyncExternalStore(
    (l) => {
      promptListeners.add(l);
      return () => promptListeners.delete(l);
    },
    () => promptWanted,
    () => false,
  );
}

/**
 * Live notifications in the open app: a toast for each new one, the unread count in the tab
 * title, and the push opt-in banner.
 */
export function LiveNotifications() {
  const { latest, unread } = useBadges();
  const { toast } = useToast();
  const pathname = usePathname();
  const seen = useRef<string | null>(null);

  useEffect(() => {
    if (!latest || seen.current === latest.id) return;
    seen.current = latest.id;
    if (QUIET_TYPES.has(latest.type) || pathname === '/inbox') return;
    toast({ title: latest.title, description: latest.body, variant: 'status' });
    if (latest.type === 'challenge_received') offerPushNotifications();
  }, [latest, pathname, toast]);

  useEffect(() => {
    const base = document.title.replace(/^\(\d+\+?\)\s*/, '');
    document.title = unread > 0 ? `(${unread > 99 ? '99+' : unread}) ${base}` : base;
  }, [unread, pathname]);

  return <PushPrompt />;
}

function PushPrompt() {
  const wanted = usePromptWanted();
  const router = useRouter();
  const { toast } = useToast();
  const [state, setState] = useState<'hidden' | 'offer' | 'install' | 'busy'>('hidden');

  useEffect(() => {
    if (!wanted) return;
    let cancelled = false;
    void (async () => {
      const support = pushSupport();
      if (support === 'unsupported' || support === 'denied') return;
      if (support === 'needs-install') {
        if (!cancelled) setState('install');
        return;
      }
      if (await currentSubscription()) return; // already on
      if (!cancelled) setState('offer');
    })();
    return () => {
      cancelled = true;
    };
  }, [wanted]);

  const dismiss = () => {
    window.localStorage.setItem(PROMPT_DISMISSED_KEY, String(Date.now()));
    setPromptWanted(false);
    setState('hidden');
  };

  const enable = async () => {
    setState('busy');
    try {
      const settings = await notificationsApi.settings();
      if (!settings.push.available || !settings.push.publicKey) {
        toast({
          title: 'Push is not available yet',
          description: 'We will email you instead. Add an email in Inbox → Preferences.',
          variant: 'status',
        });
        dismiss();
        return;
      }
      await enablePush(settings.push.publicKey);
      toast({ title: 'Push is on', description: 'You will hear about challenges here.' });
      setPromptWanted(false);
      setState('hidden');
    } catch (e) {
      toast({
        title: 'Could not turn on push',
        description: (e as Error).message,
        variant: 'error',
      });
      setState('offer');
    }
  };

  if (state === 'hidden') return null;
  return (
    <div className="px-4 pt-4 lg:px-5">
      <Banner
        variant="needs-action"
        className="max-w-[1400px]"
        action={
          <div className="flex items-center gap-2">
            {state === 'install' ? (
              <Button size="sm" variant="secondary" onClick={() => router.push('/inbox')}>
                How
              </Button>
            ) : (
              <Button size="sm" onClick={() => void enable()} loading={state === 'busy'}>
                Turn on
              </Button>
            )}
            <button
              type="button"
              onClick={dismiss}
              className="min-h-11 px-2 text-caption text-fg-muted hover:underline"
            >
              Not now
            </button>
          </div>
        }
      >
        <span className="flex flex-col gap-0.5">
          <span className="font-display text-body-sm font-semibold text-fg">
            Know the moment someone accepts
          </span>
          <span className="text-caption text-fg-muted">
            {state === 'install'
              ? 'On iPhone, add RAISE to your home screen to get notifications for challenges.'
              : 'Get a notification when you are challenged, accepted, or a challenge is about to expire.'}
          </span>
        </span>
      </Banner>
    </div>
  );
}
