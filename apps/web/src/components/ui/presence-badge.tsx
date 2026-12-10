import type { Presence } from '@raise/api-client';
import { cn } from '@/lib/cn';

/** "Online", "Active recently", "Seen 3h ago", "Seen yesterday", "Seen a while ago". */
export function presenceLabel(p: Presence, now = Date.now()): string {
  if (p.status === 'online') return 'Online';
  if (p.status === 'recent') return 'Active recently';
  if (!p.lastSeenAt) return 'Seen a while ago';
  const mins = Math.floor((now - new Date(p.lastSeenAt).getTime()) / 60_000);
  if (mins < 60) return `Seen ${Math.max(mins, 1)}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `Seen ${hours}h ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? 'Seen yesterday' : `Seen ${days} days ago`;
}

/**
 * Online status next to a player's name (tester feedback 2026-12-07). Renders nothing when
 * the status is hidden (the player's privacy setting, the viewer's, or a block).
 */
export function PresenceBadge({
  presence,
  now,
  className,
}: {
  presence: Presence | null | undefined;
  now?: number;
  className?: string;
}) {
  if (!presence) return null;
  const label = presenceLabel(presence, now);
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-caption text-fg-muted',
        className,
      )}
      title={label}
    >
      <span
        aria-hidden
        className={cn(
          'size-2 shrink-0 rounded-full',
          presence.status === 'online'
            ? 'bg-success'
            : presence.status === 'recent'
              ? 'bg-warning'
              : 'bg-fg-disabled',
        )}
      />
      <span className={presence.status === 'online' ? 'text-fg' : undefined}>{label}</span>
    </span>
  );
}
