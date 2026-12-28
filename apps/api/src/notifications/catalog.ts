/**
 * Stage 1 notification catalog (Sprint 11, F11.2; UX "Notifications catalog").
 *
 * Templates live in code (not DB strings): they ship with the events that fill them, are
 * typed, and are translated by adding a locale map. The same keys and params are stored on
 * each notification so the web client can re-render in the player's language.
 *
 * Roster invites arrive with their sprint. `sanction_applied` is emitted by Sprint 12; friend
 * requests and direct messages by Sprint 14 (only while the `messaging.dm` flag is on).
 */

export const NOTIFICATION_TYPES = [
  'challenge_received',
  'challenge_accepted',
  'challenge_declined',
  'challenge_expiring',
  // Tester feedback 2026-12-07: every way a challenge or match ends is now told.
  'challenge_expired',
  'challenge_cancelled',
  'challenge_closed',
  'match_cancelled',
  'board_challenge_new',
  'match_unplayed_warning',
  'match_voided_unplayed',
  'result_needs_confirmation',
  'result_auto_confirmed',
  'dispute_opened',
  'dispute_ruled',
  'no_show_reported',
  'new_message',
  'sanction_applied',
  'friend_request',
  'friend_accepted',
  'new_direct_message',
  // Sprint 19 (Stage 2 wallet; only sent while wallet_ui is on, since only then can money move).
  'deposit_received',
  'winnings_available',
  'withdrawal_update',
  // Sprint 20.
  'kyc_result',
  // Stage 3: tournaments.
  'tournament_match_ready',
  'tournament_check_in',
  'tournament_eliminated',
  'tournament_completed',
  'tournament_prize_won',
  'tournament_cancelled',
  'tournament_reviewed',
  // Staff only: a player-hosted event is waiting for review.
  'tournament_review_needed',
  'organizer_reviewed',
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

/** Sent to moderators and admins only, so players do not see them in their preferences. */
export const STAFF_NOTIFICATION_TYPES: ReadonlySet<NotificationType> = new Set([
  'tournament_review_needed',
]);

export type Params = Record<string, string | number | null>;

interface CatalogEntry {
  /** Preference group shown on the preferences screen. */
  group: 'challenges' | 'results' | 'disputes' | 'messages' | 'account';
  /** Default channel switches (in-app is always on). */
  defaults: { push: boolean; email: boolean };
  /** Critical notifications ignore quiet hours and cannot be switched off (TA). */
  critical: boolean;
  icon: string;
  title: (p: Params) => string;
  body: (p: Params) => string;
  link: (p: Params) => string;
}

const name = (p: Params, key = 'opponent') => String(p[key] ?? 'Your opponent');

/** Minor units → "₦1,500.00" (or "1,500.00 XAB" for other codes). Never floats in storage. */
export function money(p: Params): string {
  const minor = Number(p.amountMinor ?? 0);
  const code = String(p.currency ?? 'NGN');
  const major = (minor / 100).toLocaleString('en-NG', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return code === 'NGN' ? `₦${major}` : `${major} ${code}`;
}

const WITHDRAWAL_COPY: Record<string, { title: string; body: string }> = {
  review: {
    title: 'Your withdrawal is being reviewed',
    body: 'A moderator checks larger or flagged withdrawals. We will tell you when it moves.',
  },
  approved: { title: 'Your withdrawal is approved', body: 'It is on its way to your bank.' },
  processing: { title: 'Your withdrawal is on its way', body: 'Your bank should show it soon.' },
  paid: { title: 'Your withdrawal has been paid', body: 'Check your bank account.' },
  failed: {
    title: 'Your withdrawal did not go through',
    body: 'The bank transfer failed. We will retry or return the money to your wallet.',
  },
  rejected: {
    title: 'Your withdrawal was declined',
    body: 'The money is back in your wallet. See the reason in your wallet.',
  },
  reversed: {
    title: 'Your withdrawal was returned',
    body: 'The money is back in your wallet.',
  },
};

export const CATALOG: Record<NotificationType, CatalogEntry> = {
  challenge_received: {
    group: 'challenges',
    defaults: { push: true, email: false },
    critical: false,
    icon: 'flag',
    title: (p) => `${name(p, 'from')} challenged you`,
    body: (p) => `${p.game}. Accept or decline before it expires.`,
    link: () => '/play',
  },
  challenge_accepted: {
    group: 'challenges',
    defaults: { push: true, email: true },
    critical: false,
    icon: 'check',
    title: (p) => `${name(p)} accepted your challenge`,
    body: (p) => `${p.game}. Open the match room to agree the details.`,
    link: (p) => `/matches/${p.matchId}`,
  },
  challenge_declined: {
    group: 'challenges',
    defaults: { push: false, email: false },
    critical: false,
    icon: 'ban',
    title: (p) => `${name(p)} declined your challenge`,
    body: (p) => `${p.game}. Your challenge is closed.`,
    link: () => '/play',
  },
  challenge_expiring: {
    group: 'challenges',
    defaults: { push: true, email: false },
    critical: false,
    icon: 'hourglass',
    // role "target": an invited player who has not answered yet.
    title: (p) =>
      p.role === 'target'
        ? `${name(p, 'from')}'s challenge expires soon`
        : 'Your challenge expires soon',
    body: (p) =>
      p.role === 'target'
        ? `${p.game}. Accept or decline ${within(p)}.`
        : `${p.game} closes ${within(p)} if nobody accepts.`,
    link: () => '/play',
  },
  challenge_expired: {
    group: 'challenges',
    defaults: { push: true, email: false },
    critical: false,
    icon: 'hourglass',
    title: () => 'Your challenge expired',
    body: (p) =>
      `${p.game}. Nobody accepted in time.${p.refunded ? ' Your stake is back in your wallet.' : ''}`,
    link: () => '/play',
  },
  challenge_cancelled: {
    group: 'challenges',
    defaults: { push: true, email: false },
    critical: false,
    icon: 'ban',
    // reason: "overlap" (the poster got booked at that time), "account_deleted", or a withdrawal.
    title: (p) =>
      p.reason === 'overlap' || p.reason === 'account_deleted'
        ? `${name(p, 'from')}'s challenge is no longer available`
        : `${name(p, 'from')} withdrew their challenge`,
    body: (p) =>
      p.reason === 'overlap'
        ? `${p.game}. They are now booked for a match at that time.`
        : p.reason === 'account_deleted'
          ? `${p.game}. The player closed their account.`
          : `${p.game}. Nothing for you to do.`,
    link: () => '/play',
  },
  challenge_closed: {
    group: 'challenges',
    defaults: { push: true, email: false },
    critical: false,
    icon: 'ban',
    title: () => 'Your other challenge was closed',
    body: (p) =>
      `${p.game} at ${p.time} clashed with the match you just agreed.${p.refunded ? ' Its stake is back in your wallet.' : ''}`,
    link: () => '/play',
  },
  match_cancelled: {
    group: 'challenges',
    defaults: { push: true, email: true },
    critical: false,
    icon: 'ban',
    title: (p) => `${name(p)} cancelled your match`,
    body: (p) => `${p.game}. Any stake you put up is back in your wallet.`,
    link: (p) => `/matches/${p.matchId}`,
  },
  // Opt-in only: sent to players who switched it on, and batched per game while unread.
  board_challenge_new: {
    group: 'challenges',
    defaults: { push: false, email: false },
    critical: false,
    icon: 'flag',
    title: (p) =>
      Number(p.count ?? 1) > 1
        ? `${p.count} new ${p.game} challenges`
        : `New ${p.game} challenge from ${name(p, 'from')}`,
    body: () => 'Open the board to accept before someone else does.',
    link: () => '/play',
  },
  match_unplayed_warning: {
    group: 'results',
    defaults: { push: true, email: true },
    critical: false,
    icon: 'hourglass',
    title: () => 'Submit your result soon',
    body: (p) =>
      `${p.game} vs ${name(p)}. If no result is in by ${when(p.deadline)}, the match is voided and stakes are returned.`,
    link: (p) => `/matches/${p.matchId}`,
  },
  match_voided_unplayed: {
    group: 'results',
    defaults: { push: true, email: false },
    critical: false,
    icon: 'ban',
    title: () => 'Match voided: no result',
    body: (p) =>
      `${p.game} vs ${name(p)}. Nobody submitted a result in time, so any stake is back in your wallet.`,
    link: (p) => `/matches/${p.matchId}`,
  },
  result_needs_confirmation: {
    group: 'results',
    defaults: { push: true, email: true },
    critical: false,
    icon: 'clock',
    title: (p) => `${name(p)} submitted a result`,
    body: () => 'Confirm it or submit your own within 24 hours, or it is confirmed automatically.',
    link: (p) => `/matches/${p.matchId}`,
  },
  result_auto_confirmed: {
    group: 'results',
    defaults: { push: true, email: false },
    critical: false,
    icon: 'check-circle',
    title: () => 'Result confirmed automatically',
    body: () => 'No response within 24 hours, so the submitted result now stands.',
    link: (p) => `/matches/${p.matchId}`,
  },
  dispute_opened: {
    group: 'disputes',
    defaults: { push: true, email: true },
    critical: true,
    icon: 'alert-triangle',
    title: () => 'A dispute was opened',
    body: () => 'A moderator will review both results, the evidence and the chat.',
    link: (p) => `/matches/${p.matchId}`,
  },
  dispute_ruled: {
    group: 'disputes',
    defaults: { push: true, email: true },
    critical: true,
    icon: 'check-circle',
    title: () => 'A moderator ruled on your dispute',
    body: () => 'Open the match to see the ruling and the reason.',
    link: (p) => `/matches/${p.matchId}`,
  },
  no_show_reported: {
    group: 'results',
    defaults: { push: true, email: true },
    critical: true,
    icon: 'flag',
    title: (p) => `${name(p)} reported a no-show`,
    body: () => 'Contest it within 24 hours or the match counts as a forfeit.',
    link: (p) => `/matches/${p.matchId}`,
  },
  new_message: {
    group: 'messages',
    defaults: { push: true, email: false },
    critical: false,
    icon: 'mail',
    title: (p) =>
      Number(p.count ?? 1) > 1
        ? `${p.count} new messages from ${name(p)}`
        : `New message from ${name(p)}`,
    // Never the message text: notification bodies leave the app (push, email).
    body: () => 'Open the match chat to read it.',
    link: (p) => `/matches/${p.matchId}`,
  },
  friend_request: {
    group: 'messages',
    defaults: { push: true, email: false },
    critical: false,
    icon: 'user',
    title: (p) => `${name(p, 'from')} sent you a friend request`,
    body: () => 'Friends can message each other on RAISE.',
    link: () => '/inbox?tab=messages',
  },
  friend_accepted: {
    group: 'messages',
    defaults: { push: false, email: false },
    critical: false,
    icon: 'check',
    title: (p) => `${name(p, 'from')} accepted your friend request`,
    body: () => 'You can message each other now.',
    link: (p) => `/profile/${p.userId}`,
  },
  new_direct_message: {
    group: 'messages',
    defaults: { push: true, email: false },
    critical: false,
    icon: 'mail',
    title: (p) =>
      Number(p.count ?? 1) > 1
        ? `${p.count} new messages from ${name(p, 'from')}`
        : `New message from ${name(p, 'from')}`,
    // Never the message text: notification bodies leave the app (push, email).
    body: () => 'Open the conversation to read it.',
    link: (p) => `/messages/${p.conversationId}`,
  },
  sanction_applied: {
    group: 'account',
    defaults: { push: true, email: true },
    critical: true,
    icon: 'shield',
    title: () => 'An action was taken on your account',
    body: (p) => String(p.summary ?? 'See your account for details.'),
    link: () => '/profile',
  },
  deposit_received: {
    group: 'account',
    defaults: { push: true, email: true },
    critical: false,
    icon: 'wallet',
    title: (p) => `${money(p)} added to your wallet`,
    body: () => 'Your deposit has arrived.',
    link: () => '/wallet',
  },
  winnings_available: {
    group: 'account',
    defaults: { push: true, email: false },
    critical: false,
    icon: 'wallet',
    title: (p) => `${money(p)} is ready to withdraw`,
    body: () => 'The dispute window has closed on your winnings.',
    link: () => '/wallet',
  },
  withdrawal_update: {
    group: 'account',
    defaults: { push: true, email: true },
    // Money leaving the account: never muted, never switched off.
    critical: true,
    icon: 'wallet',
    title: (p) => WITHDRAWAL_COPY[String(p.status)]?.title ?? 'Your withdrawal was updated',
    body: (p) => WITHDRAWAL_COPY[String(p.status)]?.body ?? 'See your wallet for details.',
    link: () => '/wallet',
  },
  kyc_result: {
    group: 'account',
    defaults: { push: true, email: true },
    critical: true,
    icon: 'shield',
    title: (p) =>
      p.outcome === 'verified' ? 'Your identity is verified' : 'We could not verify your identity',
    body: (p) =>
      p.outcome === 'verified'
        ? 'Deposits, higher stakes and withdrawals are now open to you.'
        : 'Check the details and try again from your wallet.',
    link: () => '/wallet',
  },
  tournament_match_ready: {
    group: 'challenges',
    defaults: { push: true, email: true },
    critical: false,
    icon: 'trophy',
    title: (p) => `Your ${p.title} match is ready`,
    body: (p) => `You play ${name(p)}. Report the result before ${when(p.resultDeadline)}.`,
    link: (p) => `/matches/${p.matchId}`,
  },
  tournament_check_in: {
    group: 'challenges',
    defaults: { push: true, email: false },
    critical: false,
    icon: 'hourglass',
    title: (p) => `Check in for ${p.title}`,
    body: (p) => `Check in before ${when(p.startsAt)} or you will be dropped and refunded.`,
    link: (p) => `/tournaments/${p.tournamentId}`,
  },
  tournament_eliminated: {
    group: 'results',
    defaults: { push: false, email: false },
    critical: false,
    icon: 'ban',
    title: (p) => `You are out of ${p.title}`,
    body: () => 'Follow the rest of the bracket from the tournament page.',
    link: (p) => `/tournaments/${p.tournamentId}`,
  },
  tournament_completed: {
    group: 'results',
    defaults: { push: true, email: false },
    critical: false,
    icon: 'trophy',
    title: (p) => `${p.title} has finished`,
    body: (p) =>
      p.place ? `You finished ${ordinal(Number(p.place))}.` : 'See the final standings.',
    link: (p) => `/tournaments/${p.tournamentId}`,
  },
  tournament_prize_won: {
    group: 'account',
    defaults: { push: true, email: true },
    critical: false,
    icon: 'wallet',
    title: (p) => `You won ${money(p)} in ${p.title}`,
    body: () => 'It moves to your available balance once the dispute window closes.',
    link: () => '/wallet',
  },
  tournament_cancelled: {
    group: 'challenges',
    defaults: { push: true, email: true },
    critical: false,
    icon: 'ban',
    title: (p) => `${p.title} was cancelled`,
    body: (p) =>
      `${p.reason ?? 'The organizer cancelled it.'}${p.refunded ? ' Your entry fee is back in your wallet.' : ''}`,
    link: (p) => `/tournaments/${p.tournamentId}`,
  },
  tournament_reviewed: {
    group: 'account',
    defaults: { push: true, email: true },
    critical: false,
    icon: 'check',
    title: (p) => (p.approved ? `${p.title} is open for registration` : `${p.title} needs changes`),
    body: (p) =>
      String(
        p.note ?? (p.approved ? 'Players can join now.' : 'Edit the draft and submit it again.'),
      ),
    link: (p) => `/tournaments/${p.tournamentId}`,
  },
  tournament_review_needed: {
    group: 'account',
    defaults: { push: true, email: false },
    critical: false,
    icon: 'flag',
    title: (p) => `${p.title} is waiting for review`,
    body: (p) => `Submitted by ${name(p, 'from')}. Players cannot join until staff approve it.`,
    link: () => '/admin/tournaments',
  },
  organizer_reviewed: {
    group: 'account',
    defaults: { push: true, email: true },
    critical: false,
    icon: 'shield',
    title: (p) =>
      p.status === 'approved'
        ? 'You can now host tournaments'
        : p.status === 'revoked'
          ? 'Your organizer access was removed'
          : 'Your organizer application was not approved',
    body: (p) =>
      String(
        p.note ??
          (p.status === 'approved'
            ? 'Create your first event from Tournaments.'
            : 'Contact support if you have questions.'),
      ),
    link: () => '/tournaments',
  },
};

/** "in the next 12 minutes" / "within the hour". */
function within(p: Params): string {
  const m = Number(p.minutes);
  return Number.isFinite(m) && m > 0 && m < 60 ? `in the next ${m} minutes` : 'within the hour';
}

/** ISO time → "Mon 2 Dec, 18:00" (Lagos), for tournament deadlines. */
function when(iso: unknown): string {
  if (typeof iso !== 'string') return 'the deadline';
  return new Date(iso).toLocaleString('en-NG', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Africa/Lagos',
  });
}

/** 1 → "1st", 2 → "2nd", 11 → "11th", 23 → "23rd". */
function ordinal(n: number): string {
  const suffix = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return `${n}${suffix[(v - 20) % 10] ?? suffix[v] ?? suffix[0]}`;
}

export function render(type: NotificationType, params: Params) {
  const entry = CATALOG[type];
  return { title: entry.title(params), body: entry.body(params), link: entry.link(params) };
}

/**
 * Quiet hours: true when `now` falls inside [start, end) in the user's timezone. Windows
 * may wrap midnight (e.g. 22:00–07:00). Returns the end instant so deliveries can wait.
 */
export function quietUntil(
  now: Date,
  settings: { quietStartMinute: number | null; quietEndMinute: number | null; timeZone: string },
): Date | null {
  const { quietStartMinute: start, quietEndMinute: end } = settings;
  if (start === null || end === null || start === end) return null;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: settings.timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const h = Number(parts.find((p) => p.type === 'hour')?.value ?? 0) % 24;
  const m = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  const minute = h * 60 + m;
  const inside = start < end ? minute >= start && minute < end : minute >= start || minute < end;
  if (!inside) return null;
  const minutesLeft = (end - minute + 1440) % 1440 || 1440;
  return new Date(now.getTime() + minutesLeft * 60_000 - now.getSeconds() * 1000);
}
