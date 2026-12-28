import { apiFetch } from './fetch';

export type TournamentFormat = 'single_elim' | 'double_elim' | 'round_robin' | 'swiss';
export type TournamentScheduleMode = 'round_deadline' | 'fixed_start';
export type TournamentStatus =
  | 'draft'
  | 'pending_review'
  | 'registration_open'
  | 'check_in'
  | 'in_progress'
  | 'completed'
  | 'cancelled';
export type TournamentEntryStatus =
  'registered' | 'checked_in' | 'withdrawn' | 'disqualified' | 'eliminated' | 'finished';

export interface PrizeShare {
  place: number;
  /** Basis points; the table sums to 10000. */
  bps: number;
}

export interface TournamentFormatConfig {
  thirdPlaceMatch?: boolean;
  grandFinalReset?: boolean;
  legs?: 1 | 2;
  swissRounds?: number;
  pointsWin?: number;
  pointsDraw?: number;
  bestOf?: 1 | 3 | 5;
  seeding?: 'rating' | 'random';
}

export interface TournamentSummary {
  id: string;
  title: string;
  game: { key: string; name: string };
  formatKey: string;
  format: TournamentFormat;
  scheduleMode: TournamentScheduleMode;
  status: TournamentStatus;
  entryFeeMinor: number;
  currency: string;
  /** Entry fees collected so far, before the platform fee. */
  prizePoolMinor: number;
  players: number;
  minPlayers: number;
  maxPlayers: number;
  registrationOpensAt: string;
  registrationClosesAt: string;
  startsAt: string;
  organizer: { id: string; displayName: string | null };
}

export interface BracketNodeView {
  key: string;
  bracket: 'winners' | 'losers' | 'grand_final' | 'third_place' | 'group';
  round: number;
  position: number;
  status: 'waiting' | 'ready' | 'done' | 'bye' | 'void';
  draw: boolean;
  score: { a: number; b: number } | null;
  /** User ids. */
  a: string | null;
  b: string | null;
  winner: string | null;
  matchIds: string[];
}

export interface StandingRow {
  /** User id. */
  entryId: string;
  place: number;
  wins: number;
  losses: number;
  draws: number;
  points?: number;
  buchholz?: number;
  scoreDiff: number;
}

export interface TournamentEntryView {
  entryId: string;
  userId: string;
  displayName: string | null;
  status: TournamentEntryStatus;
  seed: number | null;
  finalPlace: number | null;
  prizeMinor: number | null;
}

export interface TournamentDetail extends TournamentSummary {
  description: string;
  rules: string;
  formatConfig: TournamentFormatConfig;
  roundHours: number | null;
  checkInMinutes: number | null;
  prizeTable: PrizeShare[];
  currentRound: number;
  cancelReason: string | null;
  reviewNote: string | null;
  attentionReason: string | null;
  settledAt: string | null;
  isOrganizer: boolean;
  me: {
    entryId: string;
    status: TournamentEntryStatus;
    seed: number | null;
    finalPlace: number | null;
    prizeMinor: number | null;
    nextMatchId: string | null;
  } | null;
  entries: TournamentEntryView[];
  bracket: { nodes: BracketNodeView[]; totalRounds: number } | null;
  standings: StandingRow[] | null;
}

export interface CreateTournamentRequest {
  gameKey: string;
  formatKey: string;
  title: string;
  description?: string;
  rules?: string;
  format: TournamentFormat;
  formatConfig?: TournamentFormatConfig;
  scheduleMode: TournamentScheduleMode;
  roundHours: number;
  checkInMinutes?: number;
  minPlayers: number;
  maxPlayers: number;
  entryFeeMinor?: number;
  currency?: string;
  prizeTable: PrizeShare[];
  registrationOpensAt: string;
  registrationClosesAt: string;
  startsAt: string;
}

export type TournamentView = 'upcoming' | 'live' | 'past' | 'mine' | 'hosting';

export interface OrganizerApplication {
  id: string;
  status: 'pending' | 'approved' | 'rejected' | 'revoked';
  pitch: string;
  reviewNote: string | null;
  createdAt: string;
}

export interface AdminOrganizerRow extends OrganizerApplication {
  userId: string;
  displayName: string | null;
  reviewedAt: string | null;
}

export interface AdminTournamentRow extends TournamentSummary {
  attentionReason: string | null;
  reviewNote: string | null;
}

const qs = (q: Record<string, string | number | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
};

const post = <T>(path: string, body?: unknown) =>
  apiFetch<T>(path, {
    method: 'POST',
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

export const tournamentsApi = {
  list: (q: { view?: TournamentView; game?: string; cursor?: string; limit?: number } = {}) =>
    apiFetch<{ items: TournamentSummary[]; nextCursor: string | null }>(`/tournaments${qs(q)}`),
  get: (id: string) => apiFetch<TournamentDetail>(`/tournaments/${id}`),
  create: (data: CreateTournamentRequest) => post<{ id: string }>('/tournaments', data),
  update: (id: string, data: Partial<CreateTournamentRequest>) =>
    apiFetch<{ ok: true }>(`/tournaments/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  submit: (id: string) => post<{ status: TournamentStatus }>(`/tournaments/${id}/submit`),
  register: (id: string) => post<{ entryId: string }>(`/tournaments/${id}/register`),
  withdraw: (id: string) => post<{ ok: true }>(`/tournaments/${id}/withdraw`),
  checkIn: (id: string) => post<{ ok: true }>(`/tournaments/${id}/check-in`),
  start: (id: string) => post<{ ok: true }>(`/tournaments/${id}/start`),
  cancel: (id: string, reason: string) =>
    post<{ ok: true }>(`/tournaments/${id}/cancel`, { reason }),
  disqualify: (id: string, userId: string, reason: string) =>
    post<{ ok: true }>(`/tournaments/${id}/disqualify`, { userId, reason }),
};

export const organizersApi = {
  me: () =>
    apiFetch<{
      application: OrganizerApplication | null;
      canHost: boolean;
      /** Staff: their events open at once. For players only free events do. */
      skipsReview: boolean;
    }>('/organizers/me'),
  apply: (pitch: string) =>
    post<{ id: string; status: OrganizerApplication['status'] }>('/organizers/apply', { pitch }),
};

export const adminTournamentsApi = {
  list: (status: TournamentStatus | 'attention' = 'pending_review') =>
    apiFetch<{ items: AdminTournamentRow[] }>(`/admin/tournaments${qs({ status })}`),
  review: (id: string, approve: boolean, note?: string) =>
    post<{ status: TournamentStatus }>(`/admin/tournaments/${id}/review`, { approve, note }),
  cancel: (id: string, reason: string) =>
    post<{ ok: true }>(`/admin/tournaments/${id}/cancel`, { reason }),
  clearAttention: (id: string) => post<{ ok: true }>(`/admin/tournaments/${id}/clear-attention`),
  organizers: (status: OrganizerApplication['status'] = 'pending') =>
    apiFetch<{ items: AdminOrganizerRow[] }>(`/admin/organizers${qs({ status })}`),
  reviewOrganizer: (id: string, approve: boolean, note?: string) =>
    post<{ status: string }>(`/admin/organizers/${id}/review`, { approve, note }),
  revokeOrganizer: (id: string, note?: string) =>
    post<{ status: string }>(`/admin/organizers/${id}/revoke`, { note }),
};
