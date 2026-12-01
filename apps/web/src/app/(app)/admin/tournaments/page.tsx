'use client';

import { useState } from 'react';
import Link from 'next/link';
import {
  adminTournamentsApi,
  type AdminOrganizerRow,
  type AdminTournamentRow,
} from '@raise/api-client';
import {
  Button,
  EmptyState,
  Tabs,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeaderCell,
  TableRow,
  tabPanelProps,
  useToast,
} from '@/components/ui';
import { AdminHeader, LoadState, fmt, useAdminData } from '@/features/admin/admin-kit';
import {
  FORMAT_LABEL,
  TournamentStatusChip,
  feeLabel,
} from '@/features/tournaments/tournament-kit';

type Tab = 'review' | 'attention' | 'live' | 'organizers' | 'organizers_approved';

const TABS: ReadonlyArray<{ key: Tab; label: string }> = [
  { key: 'review', label: 'Events to review' },
  { key: 'attention', label: 'Needs attention' },
  { key: 'live', label: 'Live' },
  { key: 'organizers', label: 'Organizer applications' },
  { key: 'organizers_approved', label: 'Organizers' },
];

/** Stage 3 staff queue: review player-hosted events and organizer applications. */
export default function AdminTournamentsPage() {
  const [tab, setTab] = useState<Tab>('review');
  return (
    <div className="flex flex-col gap-4">
      <AdminHeader title="Tournaments" />
      <Tabs
        items={TABS}
        value={tab}
        onChange={setTab}
        idPrefix="admin-tournaments"
        aria-label="Tournament queues"
      />
      <div {...tabPanelProps('admin-tournaments', tab)}>
        {tab === 'review' ? <EventQueue status="pending_review" /> : null}
        {tab === 'attention' ? <EventQueue status="attention" /> : null}
        {tab === 'live' ? <EventQueue status="in_progress" /> : null}
        {tab === 'organizers' ? <OrganizerQueue status="pending" /> : null}
        {tab === 'organizers_approved' ? <OrganizerQueue status="approved" /> : null}
      </div>
    </div>
  );
}

function useRun(reload: () => void) {
  const { toast } = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  return {
    busy,
    run: async (key: string, fn: () => Promise<unknown>, ok: string) => {
      setBusy(key);
      try {
        await fn();
        toast({ title: ok });
        reload();
      } catch (e) {
        toast({
          title: 'That did not work',
          description: e instanceof Error ? e.message : undefined,
          variant: 'error',
        });
      } finally {
        setBusy(null);
      }
    },
  };
}

function EventQueue({ status }: { status: 'pending_review' | 'attention' | 'in_progress' }) {
  const { data, error, reload } = useAdminData(() => adminTournamentsApi.list(status), [status]);
  const { busy, run } = useRun(reload);
  const ask = (label: string) => window.prompt(label)?.trim() ?? null;

  return (
    <div className="flex flex-col gap-3">
      <LoadState error={error} loading={!data && !error} onRetry={reload} />
      {data && data.items.length === 0 ? (
        <EmptyState
          icon="check"
          title="Nothing here"
          description="New items appear as they come in."
        />
      ) : null}
      {data && data.items.length > 0 ? (
        <Table aria-label="Tournaments">
          <TableHead>
            <TableHeaderCell>Event</TableHeaderCell>
            <TableHeaderCell>Host</TableHeaderCell>
            <TableHeaderCell>Format</TableHeaderCell>
            <TableHeaderCell>Entry</TableHeaderCell>
            <TableHeaderCell>Starts</TableHeaderCell>
            <TableHeaderCell>
              <span className="sr-only">Actions</span>
            </TableHeaderCell>
          </TableHead>
          <TableBody>
            {data.items.map((t: AdminTournamentRow) => (
              <TableRow key={t.id}>
                <TableCell>
                  <Link
                    href={`/tournaments/${t.id}`}
                    className="font-medium hover:text-accent hover:underline"
                  >
                    {t.title}
                  </Link>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-body-sm text-fg-subtle">
                    <TournamentStatusChip status={t.status} />
                    {t.game.name} · {t.players}/{t.maxPlayers} players
                  </div>
                  {t.attentionReason ? (
                    <p className="mt-1 text-body-sm text-loss">{t.attentionReason}</p>
                  ) : null}
                </TableCell>
                <TableCell>{t.organizer.displayName ?? '—'}</TableCell>
                <TableCell>{FORMAT_LABEL[t.format]}</TableCell>
                <TableCell>{feeLabel(t)}</TableCell>
                <TableCell>{fmt(t.startsAt)}</TableCell>
                <TableCell>
                  <div className="flex flex-wrap justify-end gap-2">
                    {status === 'pending_review' ? (
                      <>
                        <Button
                          size="sm"
                          loading={busy === `a${t.id}`}
                          onClick={() =>
                            void run(
                              `a${t.id}`,
                              () => adminTournamentsApi.review(t.id, true),
                              'Approved and open',
                            )
                          }
                        >
                          Approve
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          loading={busy === `r${t.id}`}
                          onClick={() => {
                            const note = ask('What should the organizer change?');
                            if (note)
                              void run(
                                `r${t.id}`,
                                () => adminTournamentsApi.review(t.id, false, note),
                                'Sent back to the organizer',
                              );
                          }}
                        >
                          Request changes
                        </Button>
                      </>
                    ) : null}
                    {status === 'attention' ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        loading={busy === `c${t.id}`}
                        onClick={() =>
                          void run(
                            `c${t.id}`,
                            () => adminTournamentsApi.clearAttention(t.id),
                            'Marked as handled',
                          )
                        }
                      >
                        Mark handled
                      </Button>
                    ) : null}
                    <Button
                      size="sm"
                      variant="danger"
                      loading={busy === `x${t.id}`}
                      onClick={() => {
                        const reason = ask(
                          'Reason for cancelling (players see this; fees are refunded)',
                        );
                        if (reason && reason.length >= 3) {
                          void run(
                            `x${t.id}`,
                            () => adminTournamentsApi.cancel(t.id, reason),
                            'Cancelled and refunded',
                          );
                        }
                      }}
                    >
                      Cancel
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : null}
    </div>
  );
}

function OrganizerQueue({ status }: { status: 'pending' | 'approved' }) {
  const { data, error, reload } = useAdminData(
    () => adminTournamentsApi.organizers(status),
    [status],
  );
  const { busy, run } = useRun(reload);
  return (
    <div className="flex flex-col gap-3">
      <LoadState error={error} loading={!data && !error} onRetry={reload} />
      {data && data.items.length === 0 ? (
        <EmptyState
          icon="check"
          title="Nothing here"
          description="Applications appear as players send them."
        />
      ) : null}
      {data && data.items.length > 0 ? (
        <Table aria-label="Organizers">
          <TableHead>
            <TableHeaderCell>Player</TableHeaderCell>
            <TableHeaderCell>Pitch</TableHeaderCell>
            <TableHeaderCell>{status === 'pending' ? 'Applied' : 'Approved'}</TableHeaderCell>
            <TableHeaderCell>
              <span className="sr-only">Actions</span>
            </TableHeaderCell>
          </TableHead>
          <TableBody>
            {data.items.map((o: AdminOrganizerRow) => (
              <TableRow key={o.id}>
                <TableCell>
                  <Link
                    href={`/profile/${o.userId}`}
                    className="font-medium hover:text-accent hover:underline"
                  >
                    {o.displayName ?? 'Player'}
                  </Link>
                </TableCell>
                <TableCell className="max-w-md whitespace-pre-line text-body-sm">
                  {o.pitch}
                </TableCell>
                <TableCell>{fmt(status === 'pending' ? o.createdAt : o.reviewedAt)}</TableCell>
                <TableCell>
                  <div className="flex flex-wrap justify-end gap-2">
                    {status === 'pending' ? (
                      <>
                        <Button
                          size="sm"
                          loading={busy === `a${o.id}`}
                          onClick={() =>
                            void run(
                              `a${o.id}`,
                              () => adminTournamentsApi.reviewOrganizer(o.id, true),
                              'Organizer approved',
                            )
                          }
                        >
                          Approve
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          loading={busy === `r${o.id}`}
                          onClick={() => {
                            const note = window.prompt('Why not? (the player sees this)')?.trim();
                            if (note)
                              void run(
                                `r${o.id}`,
                                () => adminTournamentsApi.reviewOrganizer(o.id, false, note),
                                'Application declined',
                              );
                          }}
                        >
                          Decline
                        </Button>
                      </>
                    ) : (
                      <Button
                        size="sm"
                        variant="danger"
                        loading={busy === `v${o.id}`}
                        onClick={() => {
                          const note = window
                            .prompt('Reason for removing organizer access')
                            ?.trim();
                          if (note)
                            void run(
                              `v${o.id}`,
                              () => adminTournamentsApi.revokeOrganizer(o.id, note),
                              'Access removed',
                            );
                        }}
                      >
                        Revoke
                      </Button>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : null}
    </div>
  );
}
