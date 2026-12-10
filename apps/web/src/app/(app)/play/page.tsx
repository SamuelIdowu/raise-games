'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  Avatar,
  Banner,
  Button,
  EmptyState,
  PresenceBadge,
  RatingBadge,
  ReputationBadge,
  Select,
  SkeletonCard,
  useToast,
  PageHeader,
} from '@/components/ui';
import { ChallengeCard } from '@/components/challenge/challenge-card';
import { AppPage } from '@/components/app/AppPage';
import { MyChallengesRail, NextMatchRail, RankRail } from '@/components/app/widgets';
import { useGame } from '@/components/shell/GameProvider';
import { refresh } from '@/lib/use-api';
import { useNow } from '@/lib/use-now';
import { getSocket } from '@/lib/realtime';
import { ChallengeDetailSheet } from '@/components/challenge/challenge-detail-sheet';
import { useStakeConfirm } from '@/components/challenge/stake-confirm';
import { formatMinor } from '@/lib/money';
import { useStaking } from '@/lib/staking';
import {
  CreateChallengeSheet,
  type DirectTarget,
} from '@/components/challenge/create-challenge-sheet';
import {
  ServerEvents,
  challengesApi,
  gamesApi,
  playersApi,
  type BoardQuery,
  type ChallengeCard as ChallengeCardData,
  type Game,
  type PlayerCard as PlayerCardData,
  type PlayerSearchQuery,
} from '@raise/api-client';

/** Polling is the fallback: often while the socket is down, rarely while it is live. */
const POLL_INTERVAL_MS = 20_000;
const POLL_INTERVAL_LIVE_MS = 60_000;
/** Board changes arrive in bursts (expiry sweeps); refresh at most this often. */
const LIVE_REFRESH_DEBOUNCE_MS = 1_500;
const RANKS = [
  { value: '', label: 'All ranks' },
  { value: 'rookie', label: 'Rookie' },
  { value: 'challenger', label: 'Challenger' },
  { value: 'contender', label: 'Contender' },
  { value: 'elite', label: 'Elite' },
  { value: 'champion', label: 'Champion' },
];

/**
 * Play tab (UX Flow 2–3; Sprint 5 F5.3 + Sprint 6 F6.4): game switcher, open challenge
 * board, challenges sent to the viewer, player search with a Challenge action, create
 * and detail sheets. Accepting goes straight to the match room.
 */
export default function PlayPage() {
  const router = useRouter();
  const { toast } = useToast();
  const [games, setGames] = useState<Game[]>([]);
  const { currentGame, setCurrentGame, games: shellGames } = useGame();
  // The board starts on the game picked in the header; "All games" is a local override.
  const [selectedGame, setSelectedGame] = useState<string>(currentGame);
  const [view, setView] = useState<'board' | 'players' | 'mine'>('board');
  /** "Mine": every challenge I posted, newest first, whatever became of it. */
  const [history, setHistory] = useState<ChallengeCardData[]>([]);
  const [historyCursor, setHistoryCursor] = useState<string | null>(null);
  const [historyState, setHistoryState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyFilter, setHistoryFilter] = useState<HistoryFilter>('all');
  const historySeq = useRef(0);
  // Tester feedback 2026-12-07: find posters who can play now.
  const [onlineOnly, setOnlineOnly] = useState(false);
  // Sprint 21: stake-first board (ADR 0003 §4): filter by band once staking is open.
  const confirmStake = useStakeConfirm();
  const { info: staking } = useStaking();
  const [band, setBand] = useState('all');
  const bandOptions = [
    { value: 'all', label: 'All stakes' },
    { value: 'free', label: 'Free' },
    ...(staking?.stakeBands ?? []).map((b, i) => ({
      value: String(i),
      label: `${b.label}: ${formatMinor(b.minMinor)}–${formatMinor(b.maxMinor)}`,
    })),
  ];
  const stakeRange = (q: BoardQuery) => {
    if (band === 'free') {
      q.minStake = 0;
      q.maxStake = 0;
    } else if (band !== 'all') {
      const b = staking?.stakeBands[Number(band)];
      if (b) {
        q.minStake = b.minMinor;
        q.maxStake = b.maxMinor;
      }
    }
    return q;
  };

  const [challenges, setChallenges] = useState<ChallengeCardData[]>([]);
  const [forMe, setForMe] = useState<ChallengeCardData[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- follow the header switcher
    setSelectedGame(currentGame);
    setLoading(true);
  }, [currentGame]);

  const [createOpen, setCreateOpen] = useState<{ target?: DirectTarget } | null>(null);

  // The header CTA links to /play?create=1: open the create sheet, then drop the param.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('create') !== '1') return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-shot URL intent
    setCreateOpen({});
    router.replace('/play');
  }, [router]);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const requestSeq = useRef(0);
  /** When the board was last fetched (live mode polls only if nothing refreshed it). */
  const lastLoad = useRef(0);
  const now = useNow();

  useEffect(() => {
    gamesApi
      .list()
      .then(setGames)
      .catch(() => setGames([]));
  }, []);

  /** First page of the board plus direct challenges for me. Polls; never auto-pages. */
  const loadFirstPage = useCallback(async () => {
    const seq = ++requestSeq.current;
    lastLoad.current = Date.now();
    const q: BoardQuery = stakeRange({ limit: 20 });
    if (selectedGame !== 'all') q.game = selectedGame;
    try {
      const [board, mine] = await Promise.all([
        challengesApi.list(q),
        challengesApi.list({ ...q, forMe: 'true' }),
      ]);
      if (seq !== requestSeq.current) return; // a newer request (game switch) won
      setChallenges(board.items);
      setForMe(mine.items);
      setNextCursor(board.nextCursor);
      setError(null);
    } catch (e) {
      if (seq === requestSeq.current)
        setError(e instanceof Error ? e.message : 'Could not load challenges');
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- stakeRange reads band + bands
  }, [selectedGame, band, staking]);

  useEffect(() => {
    // loadFirstPage sets state only after its fetch resolves; the rule cannot see past the await.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadFirstPage();
    // Live board (F5.4, audit B32): refresh when a challenge appears or leaves; keep polling
    // as the fallback, slower while the socket is connected.
    const socket = getSocket();
    let debounce: ReturnType<typeof setTimeout> | null = null;
    const onBoardChanged = () => {
      if (debounce) return;
      debounce = setTimeout(() => {
        debounce = null;
        void loadFirstPage();
      }, LIVE_REFRESH_DEBOUNCE_MS);
    };
    socket?.on(ServerEvents.BoardChanged, onBoardChanged);
    const id = setInterval(() => {
      if (!socket?.connected || Date.now() - lastLoad.current >= POLL_INTERVAL_LIVE_MS) {
        void loadFirstPage();
      }
    }, POLL_INTERVAL_MS);
    return () => {
      clearInterval(id);
      if (debounce) clearTimeout(debounce);
      socket?.off(ServerEvents.BoardChanged, onBoardChanged);
    };
  }, [loadFirstPage]);

  const loadMore = async () => {
    if (!nextCursor) return;
    setLoadingMore(true);
    try {
      const q: BoardQuery = stakeRange({ limit: 20, cursor: nextCursor });
      if (selectedGame !== 'all') q.game = selectedGame;
      const page = await challengesApi.list(q);
      setChallenges((prev) => [
        ...prev,
        ...page.items.filter((c) => !prev.some((p) => p.id === c.id)),
      ]);
      setNextCursor(page.nextCursor);
    } catch (e) {
      toast({ title: 'Could not load more', description: (e as Error).message, variant: 'error' });
    } finally {
      setLoadingMore(false);
    }
  };

  /** First page with no cursor (replaces the list), or the next page after `cursor`. */
  const loadHistory = useCallback(
    async (cursor?: string) => {
      const seq = ++historySeq.current;
      if (!cursor) setHistoryState('loading');
      const q: BoardQuery = { mine: 'true', status: 'all', limit: 20 };
      if (selectedGame !== 'all') q.game = selectedGame;
      if (cursor) q.cursor = cursor;
      try {
        const page = await challengesApi.list(q);
        if (seq !== historySeq.current) return;
        setHistory((prev) =>
          cursor
            ? [...prev, ...page.items.filter((c) => !prev.some((p) => p.id === c.id))]
            : page.items,
        );
        setHistoryCursor(page.nextCursor);
        setHistoryError(null);
        setHistoryState('ready');
      } catch (e) {
        if (seq !== historySeq.current) return;
        const message = e instanceof Error ? e.message : 'Could not load your challenges';
        if (cursor) {
          toast({ title: 'Could not load more', description: message, variant: 'error' });
        } else {
          setHistoryError(message);
          setHistoryState('error');
        }
      }
    },
    [selectedGame, toast],
  );

  useEffect(() => {
    // The fetch sets state only after it resolves.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (view === 'mine') void loadHistory();
  }, [view, loadHistory]);

  const all = [...forMe, ...challenges, ...history];
  const shown = onlineOnly
    ? challenges.filter((c) => c.poster.presence?.status === 'online')
    : challenges;
  const findChallenge = (id: string) => all.find((c) => c.id === id);

  const accept = async (c: ChallengeCardData) => {
    // Sprint 21: staked challenges state the amounts and rating gap first.
    const opts = await confirmStake(c);
    if (!opts) return;
    setPendingId(c.id);
    try {
      const { matchId } = await challengesApi.accept(c.id, opts);
      toast({
        title: 'Challenge accepted',
        description: 'Opening the match room.',
        variant: 'status',
      });
      refresh('challenges');
      refresh('matches');
      router.push(`/matches/${matchId}`);
    } catch (e) {
      toast({ title: 'Could not accept', description: (e as Error).message, variant: 'error' });
      void loadFirstPage();
    } finally {
      setPendingId(null);
    }
  };

  const decline = async (c: ChallengeCardData) => {
    setPendingId(c.id);
    try {
      await challengesApi.decline(c.id);
      setForMe((prev) => prev.filter((x) => x.id !== c.id));
      setDetailId(null);
      toast({ title: 'Challenge declined', variant: 'status' });
    } catch (e) {
      toast({ title: 'Could not decline', description: (e as Error).message, variant: 'error' });
    } finally {
      setPendingId(null);
    }
  };

  const cancel = async (c: ChallengeCardData) => {
    setPendingId(c.id);
    try {
      await challengesApi.cancel(c.id);
      setChallenges((prev) => prev.filter((x) => x.id !== c.id));
      setHistory((prev) => prev.map((x) => (x.id === c.id ? { ...x, status: 'cancelled' } : x)));
      refresh('challenges');
      toast({ title: 'Challenge cancelled', variant: 'status' });
    } catch (e) {
      toast({ title: 'Could not cancel', description: (e as Error).message, variant: 'error' });
    } finally {
      setPendingId(null);
    }
  };

  const detail = detailId ? findChallenge(detailId) : undefined;

  return (
    <AppPage
      rail={
        <>
          <NextMatchRail />
          <MyChallengesRail />
          <RankRail />
        </>
      }
      header={
        <PageHeader
          eyebrow="Open challenges"
          title="Play"
          subtitle="Accept an open challenge and the match room opens straight away, or post your own."
          // action={
          //   <Button
          //     variant="brand"
          //     arrow
          //     onClick={() => setCreateOpen({})}
          //     disabled={games.length === 0}
          //   >
          //     Create challenge
          //   </Button>
          // }
        />
      }
    >
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-48 flex-1 sm:flex-none">
          <Select
            label="Game"
            value={selectedGame}
            options={[
              { value: 'all', label: 'All games' },
              ...games.map((g) => ({ value: g.key, label: g.name })),
            ]}
            onChange={(v) => {
              setSelectedGame(v);
              // Keep the header in step when a single game is picked here.
              if (shellGames.some((g) => g.id === v)) setCurrentGame(v as typeof currentGame);
              setLoading(true);
            }}
          />
        </div>

        {staking && staking.stakeBands.length > 0 ? (
          <div className="min-w-48 flex-1 sm:flex-none">
            <Select
              label="Stake"
              value={band}
              options={bandOptions}
              onChange={(v) => {
                setBand(v);
                setLoading(true);
              }}
            />
          </div>
        ) : null}

        {/* Views and the online filter share one row; full width on phones. */}
        <div className="flex w-full gap-2 sm:w-auto">
          {/* Segmented control: same height as the fields beside it. */}
          <div
            role="tablist"
            aria-label="Play views"
            className="flex h-11 flex-1 rounded-control border border-line bg-surface p-1 sm:flex-none lg:h-9"
          >
            {(['board', 'players', 'mine'] as const).map((v) => (
              <button
                key={v}
                type="button"
                role="tab"
                aria-selected={view === v}
                onClick={() => setView(v)}
                className={`flex-1 rounded-[calc(var(--radius-control)-2px)] px-3 font-display sm:px-4 text-[11px] font-bold uppercase tracking-[0.04em] transition-colors ${
                  view === v ? 'bg-accent text-on-accent' : 'text-fg-subtle hover:text-fg'
                }`}
              >
                {v === 'board' ? 'Board' : v === 'players' ? 'Players' : 'Mine'}
              </button>
            ))}
          </div>

          {view === 'board' ? (
            <button
              type="button"
              aria-pressed={onlineOnly}
              onClick={() => setOnlineOnly((v) => !v)}
              className={`inline-flex h-11 shrink-0 items-center gap-2 rounded-control border px-3 text-body-sm transition-colors lg:h-9 ${
                onlineOnly
                  ? 'border-accent bg-accent-subtle text-fg'
                  : 'border-line bg-surface text-fg-muted hover:text-fg'
              }`}
            >
              <span aria-hidden className="size-2 rounded-full bg-success" />
              Online<span className="hidden sm:inline"> now</span>
            </button>
          ) : null}
        </div>
      </div>

      {view === 'board' ? (
        <div className="space-y-6">
          {forMe.length > 0 ? (
            <section aria-labelledby="for-me-heading" className="space-y-3">
              <h2 id="for-me-heading" className="eyebrow">
                Challenges for you · {forMe.length}
              </h2>
              <div className="grid grid-cols-[minmax(0,1fr)] gap-4 xl:grid-cols-2">
                {forMe.map((c) => (
                  <ChallengeCard
                    key={c.id}
                    challenge={c}
                    pending={pendingId === c.id}
                    onAccept={() => accept(c)}
                    onDecline={() => decline(c)}
                    onCancel={() => setDetailId(c.id)}
                    onDetails={() => setDetailId(c.id)}
                    now={now}
                  />
                ))}
              </div>
            </section>
          ) : null}

          <section aria-labelledby="board-heading" className="space-y-3">
            <h2 id="board-heading" className="sr-only">
              Open challenges
            </h2>
            {loading && challenges.length === 0 ? (
              <div
                className="grid grid-cols-[minmax(0,1fr)] gap-4 xl:grid-cols-2"
                aria-busy="true"
                aria-label="Loading challenges"
              >
                <SkeletonCard />
                <SkeletonCard />
                <SkeletonCard />
                <SkeletonCard />
              </div>
            ) : error && challenges.length === 0 ? (
              <Banner
                variant="offline"
                action={
                  <Button size="sm" variant="secondary" onClick={() => void loadFirstPage()}>
                    Try again
                  </Button>
                }
              >
                Could not load the board. {error}
              </Banner>
            ) : onlineOnly && shown.length === 0 && challenges.length > 0 ? (
              <EmptyState
                icon="user"
                title="Nobody online right now"
                description="None of these posters is online at the moment. Show everyone, or post your own challenge."
                action={
                  <Button variant="secondary" onClick={() => setOnlineOnly(false)}>
                    Show everyone
                  </Button>
                }
              />
            ) : challenges.length === 0 ? (
              <EmptyState
                icon="trophy"
                title="No open challenges"
                description={
                  selectedGame === 'all'
                    ? 'Be the first: post a challenge and someone will pick it up.'
                    : 'Nobody has posted for this game yet. Post the first one.'
                }
              />
            ) : (
              <>
                <div className="grid grid-cols-[minmax(0,1fr)] gap-4 xl:grid-cols-2">
                  {shown.map((c) => (
                    <ChallengeCard
                      key={c.id}
                      challenge={c}
                      pending={pendingId === c.id}
                      onAccept={() => accept(c)}
                      onDecline={() => decline(c)}
                      onCancel={() => setDetailId(c.id)}
                      onDetails={() => setDetailId(c.id)}
                      now={now}
                    />
                  ))}
                </div>
                {nextCursor ? (
                  <div className="py-2 text-center">
                    <Button variant="secondary" loading={loadingMore} onClick={loadMore}>
                      Load more
                    </Button>
                  </div>
                ) : null}
              </>
            )}
          </section>
        </div>
      ) : view === 'players' ? (
        <PlayersView
          selectedGame={selectedGame}
          onChallenge={(p) =>
            setCreateOpen({
              target: { userId: p.userId, username: p.username, gameKey: p.game.key },
            })
          }
        />
      ) : (
        <HistoryView
          items={history}
          state={historyState}
          error={historyError}
          hasMore={historyCursor !== null}
          filter={historyFilter}
          onFilter={setHistoryFilter}
          onRetry={() => void loadHistory()}
          onMore={() => loadHistory(historyCursor ?? undefined)}
          onPost={() => setCreateOpen({})}
          renderCard={(c) => (
            <ChallengeCard
              key={c.id}
              challenge={c}
              pending={pendingId === c.id}
              onAccept={() => accept(c)}
              onDecline={() => decline(c)}
              onCancel={() => setDetailId(c.id)}
              onDetails={() => setDetailId(c.id)}
              now={now}
            />
          )}
        />
      )}

      {createOpen ? (
        <CreateChallengeSheet
          open
          games={games}
          initialGameKey={selectedGame}
          target={createOpen.target}
          onClose={() => setCreateOpen(null)}
          onCreated={() => {
            setCreateOpen(null);
            void loadFirstPage();
          }}
        />
      ) : null}

      {detailId ? (
        <ChallengeDetailSheet
          challengeId={detailId}
          summary={detail}
          pending={pendingId === detailId}
          onClose={() => setDetailId(null)}
          onAccept={() => detail && accept(detail)}
          onDecline={() => detail && decline(detail)}
          onCancel={async () => {
            if (detail) await cancel(detail);
          }}
        />
      ) : null}
    </AppPage>
  );
}

function PlayersView({
  selectedGame,
  onChallenge,
}: {
  selectedGame: string;
  onChallenge: (player: PlayerCardData) => void;
}) {
  const [search, setSearch] = useState<PlayerSearchQuery>({});
  const [players, setPlayers] = useState<PlayerCardData[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  useEffect(() => {
    const mine = ++seq.current;
    const q: PlayerSearchQuery = { ...search, limit: 20 };
    if (selectedGame !== 'all') q.game = selectedGame;
    const t = setTimeout(() => {
      playersApi
        .search(q)
        .then((res) => {
          if (mine !== seq.current) return;
          setPlayers(res.items);
          setNextCursor(res.nextCursor);
          setError(null);
        })
        .catch((e: Error) => mine === seq.current && setError(e.message))
        .finally(() => mine === seq.current && setLoading(false));
    }, 150);
    return () => clearTimeout(t);
  }, [search, selectedGame]);

  const loadMore = async () => {
    if (!nextCursor) return;
    const q: PlayerSearchQuery = { ...search, limit: 20, cursor: nextCursor };
    if (selectedGame !== 'all') q.game = selectedGame;
    const res = await playersApi.search(q);
    setPlayers((prev) => [...prev, ...res.items]);
    setNextCursor(res.nextCursor);
  };

  return (
    <div className="space-y-4">
      <div className="max-w-xs">
        <Select
          label="Rank"
          value={search.rank ?? ''}
          options={RANKS}
          onChange={(v) =>
            setSearch((s) => ({ ...s, rank: (v || undefined) as PlayerSearchQuery['rank'] }))
          }
        />
      </div>

      {loading && players.length === 0 ? (
        <div className="space-y-3" aria-busy="true" aria-label="Loading players">
          <SkeletonCard />
          <SkeletonCard />
        </div>
      ) : error ? (
        <Banner variant="offline">Could not load players. {error}</Banner>
      ) : players.length === 0 ? (
        <EmptyState
          icon="user"
          title="No players match"
          description="Clear a filter, or pick another game."
          action={
            <Button variant="secondary" onClick={() => setSearch({})}>
              Clear filters
            </Button>
          }
        />
      ) : (
        <div className="space-y-4">
          <div className="grid grid-cols-[minmax(0,1fr)] gap-4 xl:grid-cols-2">
            {players.map((p) => (
              <article
                key={`${p.userId}-${p.game.key}`}
                className="flex items-center gap-3 surface-card rounded-card p-4"
              >
                <Avatar username={p.username} size={32} />
                <div className="min-w-0 flex-1">
                  <Link
                    href={`/profile/${p.userId}`}
                    className="block truncate font-display text-body font-semibold text-fg hover:text-accent"
                  >
                    {p.username}
                  </Link>
                  <p className="text-caption text-fg-muted">
                    {p.game.name} · {p.rankLabel}
                    {p.city ? ` · ${p.city}` : ''}
                  </p>
                  <div className="mt-1 flex flex-wrap items-center gap-2">
                    <RatingBadge value={p.rating} provisional={p.provisional} />
                    <span className="text-caption text-fg-muted tabular">{p.record}</span>
                    <PresenceBadge presence={p.presence} />
                    <ReputationBadge level={p.reputation} />
                  </div>
                </div>
                <Button size="sm" variant="secondary" onClick={() => onChallenge(p)}>
                  Challenge
                </Button>
              </article>
            ))}
          </div>
          {nextCursor ? (
            <div className="py-2 text-center">
              <Button variant="secondary" onClick={() => void loadMore()}>
                Load more
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

type HistoryFilter = 'all' | 'open' | 'accepted' | 'expired' | 'cancelled';

const HISTORY_FILTERS: Array<{ value: HistoryFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'open', label: 'Open' },
  { value: 'accepted', label: 'Accepted' },
  { value: 'expired', label: 'Expired' },
  { value: 'cancelled', label: 'Cancelled' },
];

/** What became of a challenge, counting an open one past its deadline as expired. */
function outcomeOf(c: ChallengeCardData, now: number): HistoryFilter {
  if (c.status === 'open') return new Date(c.expiresAt).getTime() <= now ? 'expired' : 'open';
  if (c.status === 'accepted' || c.status === 'expired' || c.status === 'cancelled') {
    return c.status;
  }
  return 'all';
}

/** "Mine" tab: the challenges I posted, with what happened to each. */
function HistoryView({
  items,
  state,
  error,
  hasMore,
  filter,
  onFilter,
  onRetry,
  onMore,
  onPost,
  renderCard,
}: {
  items: ChallengeCardData[];
  state: 'loading' | 'ready' | 'error';
  error: string | null;
  hasMore: boolean;
  filter: HistoryFilter;
  onFilter: (f: HistoryFilter) => void;
  onRetry: () => void;
  onMore: () => Promise<void>;
  onPost: () => void;
  renderCard: (c: ChallengeCardData) => ReactNode;
}) {
  const now = useNow();
  const [loadingMore, setLoadingMore] = useState(false);
  const counts = new Map<HistoryFilter, number>();
  for (const c of items) {
    const o = outcomeOf(c, now);
    counts.set(o, (counts.get(o) ?? 0) + 1);
  }
  const shown = filter === 'all' ? items : items.filter((c) => outcomeOf(c, now) === filter);

  return (
    <section aria-labelledby="history-heading" className="space-y-4">
      <h2 id="history-heading" className="sr-only">
        Challenges you posted
      </h2>
      <div className="max-w-xs">
        <Select
          label="Status"
          value={filter}
          options={HISTORY_FILTERS.map((f) => ({
            value: f.value,
            label:
              f.value === 'all'
                ? `All (${items.length})`
                : `${f.label} (${counts.get(f.value) ?? 0})`,
          }))}
          onChange={(v) => onFilter(v as HistoryFilter)}
        />
      </div>

      {state === 'loading' && items.length === 0 ? (
        <div className="space-y-3" aria-busy="true" aria-label="Loading your challenges">
          <SkeletonCard />
          <SkeletonCard />
        </div>
      ) : state === 'error' ? (
        <Banner
          variant="offline"
          action={
            <Button size="sm" variant="secondary" onClick={onRetry}>
              Try again
            </Button>
          }
        >
          Could not load your challenges. {error}
        </Banner>
      ) : items.length === 0 ? (
        <EmptyState
          icon="trophy"
          title="You have not posted a challenge yet"
          description="Challenges you post show here with what happened to each: accepted, expired or cancelled."
          action={<Button onClick={onPost}>Post a challenge</Button>}
        />
      ) : shown.length === 0 ? (
        <EmptyState
          icon="trophy"
          title="None with this status"
          description={
            hasMore ? 'Load older challenges, or pick another status.' : 'Pick another status.'
          }
          action={
            <Button variant="secondary" onClick={() => onFilter('all')}>
              Show all
            </Button>
          }
        />
      ) : (
        <div className="grid grid-cols-[minmax(0,1fr)] gap-4 xl:grid-cols-2">
          {shown.map(renderCard)}
        </div>
      )}

      {hasMore && state === 'ready' ? (
        <div className="py-2 text-center">
          <Button
            variant="secondary"
            loading={loadingMore}
            onClick={async () => {
              setLoadingMore(true);
              try {
                await onMore();
              } finally {
                setLoadingMore(false);
              }
            }}
          >
            Load older
          </Button>
        </div>
      ) : null}
    </section>
  );
}
