import { z } from 'zod';
import { MAX_PLAYERS, MAX_ROUND_HOURS, MIN_PLAYERS, MIN_ROUND_HOURS } from './tournaments.rules';

const money = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const formatConfigSchema = z
  .object({
    thirdPlaceMatch: z.boolean().optional(),
    grandFinalReset: z.boolean().optional(),
    legs: z.union([z.literal(1), z.literal(2)]).optional(),
    swissRounds: z.number().int().min(1).max(20).optional(),
    pointsWin: z.number().int().min(0).max(10).optional(),
    pointsDraw: z.number().int().min(0).max(10).optional(),
    bestOf: z.union([z.literal(1), z.literal(3), z.literal(5)]).optional(),
    /** How players are seeded: by rating for the game (default) or at random. */
    seeding: z.enum(['rating', 'random']).optional(),
  })
  .strict();
export type FormatConfigInput = z.infer<typeof formatConfigSchema>;

const tournamentFields = {
  gameKey: z.string().min(1).max(64),
  formatKey: z.string().min(1).max(64),
  title: z.string().trim().min(3).max(80),
  description: z.string().max(2000).default(''),
  rules: z.string().max(4000).default(''),
  format: z.enum(['single_elim', 'double_elim', 'round_robin', 'swiss']),
  formatConfig: formatConfigSchema.default({}),
  scheduleMode: z.enum(['round_deadline', 'fixed_start']),
  roundHours: z.number().int().min(MIN_ROUND_HOURS).max(MAX_ROUND_HOURS),
  checkInMinutes: z.number().int().min(5).max(1440).optional(),
  minPlayers: z.number().int().min(MIN_PLAYERS).max(MAX_PLAYERS),
  maxPlayers: z.number().int().min(MIN_PLAYERS).max(MAX_PLAYERS),
  entryFeeMinor: money.default(0),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .default('NGN'),
  prizeTable: z
    .array(
      z.object({
        place: z.number().int().min(1).max(64),
        bps: z.number().int().min(1).max(10_000),
      }),
    )
    .min(1)
    .max(64),
  registrationOpensAt: z.iso.datetime(),
  registrationClosesAt: z.iso.datetime(),
  startsAt: z.iso.datetime(),
};

export const createTournamentSchema = z.object(tournamentFields).strict();
export type CreateTournamentRequest = z.infer<typeof createTournamentSchema>;

/** Drafts only; every field optional. */
export const updateTournamentSchema = createTournamentSchema.partial();
export type UpdateTournamentRequest = z.infer<typeof updateTournamentSchema>;

export const listTournamentsQuerySchema = z.object({
  /** upcoming: open for registration or about to start; live: in progress; past: finished. */
  view: z.enum(['upcoming', 'live', 'past', 'mine', 'hosting']).default('upcoming'),
  game: z.string().min(1).max(64).optional(),
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export type ListTournamentsQuery = z.infer<typeof listTournamentsQuerySchema>;

export const tournamentIdParamSchema = z.object({ id: z.uuid() });
export type TournamentIdParam = z.infer<typeof tournamentIdParamSchema>;

export const cancelTournamentSchema = z.object({ reason: z.string().trim().min(3).max(500) });
export type CancelTournamentRequest = z.infer<typeof cancelTournamentSchema>;

export const disqualifySchema = z.object({
  userId: z.uuid(),
  reason: z.string().trim().min(3).max(500),
});
export type DisqualifyRequest = z.infer<typeof disqualifySchema>;

export const reviewSchema = z.object({
  approve: z.boolean(),
  note: z.string().trim().max(500).optional(),
});
export type ReviewRequest = z.infer<typeof reviewSchema>;

export const applyOrganizerSchema = z.object({ pitch: z.string().trim().min(20).max(1000) });
export type ApplyOrganizerRequest = z.infer<typeof applyOrganizerSchema>;

export const organizerQuerySchema = z.object({
  status: z.enum(['pending', 'approved', 'rejected', 'revoked']).default('pending'),
});
export type OrganizerQuery = z.infer<typeof organizerQuerySchema>;

export const adminTournamentsQuerySchema = z.object({
  status: z
    .enum([
      'draft',
      'pending_review',
      'registration_open',
      'check_in',
      'in_progress',
      'completed',
      'cancelled',
      'attention',
    ])
    .default('pending_review'),
});
export type AdminTournamentsQuery = z.infer<typeof adminTournamentsQuerySchema>;
