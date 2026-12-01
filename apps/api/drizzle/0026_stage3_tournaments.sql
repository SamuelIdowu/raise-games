CREATE TYPE "public"."tournament_entry_status" AS ENUM('registered', 'checked_in', 'withdrawn', 'disqualified', 'eliminated', 'finished');--> statement-breakpoint
CREATE TYPE "public"."tournament_format" AS ENUM('single_elim', 'double_elim', 'round_robin', 'swiss');--> statement-breakpoint
CREATE TYPE "public"."tournament_schedule_mode" AS ENUM('round_deadline', 'fixed_start');--> statement-breakpoint
CREATE TYPE "public"."tournament_status" AS ENUM('draft', 'pending_review', 'registration_open', 'check_in', 'in_progress', 'completed', 'cancelled');--> statement-breakpoint
CREATE TABLE "organizer_applications" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"pitch" text DEFAULT '' NOT NULL,
	"reviewed_by_id" uuid,
	"reviewed_at" timestamp with time zone,
	"review_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tournament_entries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tournament_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"game_profile_id" uuid NOT NULL,
	"status" "tournament_entry_status" DEFAULT 'registered' NOT NULL,
	"seed" integer,
	"final_place" integer,
	"prize_minor" bigint,
	"fee_status" text DEFAULT 'none' NOT NULL,
	"fee_minor" bigint DEFAULT 0 NOT NULL,
	"fee_hold_tx_id" uuid,
	"fee_refund_tx_id" uuid,
	"checked_in_at" timestamp with time zone,
	"withdrawn_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tournament_matches" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tournament_id" uuid NOT NULL,
	"node_key" text NOT NULL,
	"game" integer DEFAULT 1 NOT NULL,
	"round" integer NOT NULL,
	"match_id" uuid NOT NULL,
	"applied_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tournaments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organizer_id" uuid NOT NULL,
	"game_id" uuid NOT NULL,
	"format_id" uuid NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"rules" text DEFAULT '' NOT NULL,
	"format" "tournament_format" NOT NULL,
	"format_config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"schedule_mode" "tournament_schedule_mode" NOT NULL,
	"round_hours" integer,
	"check_in_minutes" integer,
	"min_players" integer NOT NULL,
	"max_players" integer NOT NULL,
	"entry_fee_minor" bigint DEFAULT 0 NOT NULL,
	"currency" text DEFAULT 'NGN' NOT NULL,
	"fee_schedule_version" integer DEFAULT 1 NOT NULL,
	"prize_table" jsonb NOT NULL,
	"status" "tournament_status" DEFAULT 'draft' NOT NULL,
	"registration_opens_at" timestamp with time zone NOT NULL,
	"registration_closes_at" timestamp with time zone NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"bracket" jsonb,
	"current_round" integer DEFAULT 0 NOT NULL,
	"round_deadline_at" timestamp with time zone,
	"reviewed_by_id" uuid,
	"reviewed_at" timestamp with time zone,
	"review_note" text,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"cancel_reason" text,
	"settle_transaction_id" uuid,
	"settled_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "challenges" ADD COLUMN "competition_id" uuid;--> statement-breakpoint
ALTER TABLE "organizer_applications" ADD CONSTRAINT "organizer_applications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organizer_applications" ADD CONSTRAINT "organizer_applications_reviewed_by_id_users_id_fk" FOREIGN KEY ("reviewed_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tournament_entries" ADD CONSTRAINT "tournament_entries_tournament_id_tournaments_id_fk" FOREIGN KEY ("tournament_id") REFERENCES "public"."tournaments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tournament_entries" ADD CONSTRAINT "tournament_entries_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tournament_entries" ADD CONSTRAINT "tournament_entries_game_profile_id_game_profiles_id_fk" FOREIGN KEY ("game_profile_id") REFERENCES "public"."game_profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tournament_entries" ADD CONSTRAINT "tournament_entries_fee_hold_tx_id_ledger_transactions_id_fk" FOREIGN KEY ("fee_hold_tx_id") REFERENCES "public"."ledger_transactions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tournament_entries" ADD CONSTRAINT "tournament_entries_fee_refund_tx_id_ledger_transactions_id_fk" FOREIGN KEY ("fee_refund_tx_id") REFERENCES "public"."ledger_transactions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tournament_matches" ADD CONSTRAINT "tournament_matches_tournament_id_tournaments_id_fk" FOREIGN KEY ("tournament_id") REFERENCES "public"."tournaments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tournament_matches" ADD CONSTRAINT "tournament_matches_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tournaments" ADD CONSTRAINT "tournaments_organizer_id_users_id_fk" FOREIGN KEY ("organizer_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tournaments" ADD CONSTRAINT "tournaments_game_id_games_id_fk" FOREIGN KEY ("game_id") REFERENCES "public"."games"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tournaments" ADD CONSTRAINT "tournaments_format_id_game_formats_id_fk" FOREIGN KEY ("format_id") REFERENCES "public"."game_formats"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tournaments" ADD CONSTRAINT "tournaments_reviewed_by_id_users_id_fk" FOREIGN KEY ("reviewed_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tournaments" ADD CONSTRAINT "tournaments_settle_transaction_id_ledger_transactions_id_fk" FOREIGN KEY ("settle_transaction_id") REFERENCES "public"."ledger_transactions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "organizer_applications_live_uq" ON "organizer_applications" USING btree ("user_id") WHERE "organizer_applications"."status" IN ('pending', 'approved');--> statement-breakpoint
CREATE INDEX "organizer_applications_status_idx" ON "organizer_applications" USING btree ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "tournament_entries_tournament_user_uq" ON "tournament_entries" USING btree ("tournament_id","user_id");--> statement-breakpoint
CREATE INDEX "tournament_entries_user_idx" ON "tournament_entries" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "tournament_matches_node_game_uq" ON "tournament_matches" USING btree ("tournament_id","node_key","game");--> statement-breakpoint
CREATE UNIQUE INDEX "tournament_matches_match_uq" ON "tournament_matches" USING btree ("match_id");--> statement-breakpoint
CREATE INDEX "tournaments_status_start_idx" ON "tournaments" USING btree ("status","starts_at");--> statement-breakpoint
CREATE INDEX "tournaments_organizer_idx" ON "tournaments" USING btree ("organizer_id","created_at");--> statement-breakpoint
CREATE INDEX "tournaments_game_idx" ON "tournaments" USING btree ("game_id","status");--> statement-breakpoint
CREATE INDEX "tournaments_round_deadline_idx" ON "tournaments" USING btree ("status","round_deadline_at");--> statement-breakpoint
ALTER TABLE "challenges" ADD CONSTRAINT "challenges_competition_id_tournaments_id_fk" FOREIGN KEY ("competition_id") REFERENCES "public"."tournaments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "matches" ADD CONSTRAINT "matches_competition_id_tournaments_id_fk" FOREIGN KEY ("competition_id") REFERENCES "public"."tournaments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "challenges_competition_idx" ON "challenges" USING btree ("competition_id");