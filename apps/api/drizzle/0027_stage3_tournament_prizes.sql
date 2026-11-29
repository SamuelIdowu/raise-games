ALTER TABLE "tournament_entries" ADD COLUMN "prize_status" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "tournament_entries" ADD COLUMN "prize_release_after" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tournament_entries" ADD COLUMN "prize_payout_tx_id" uuid;--> statement-breakpoint
ALTER TABLE "tournaments" ADD COLUMN "attention_reason" text;--> statement-breakpoint
ALTER TABLE "tournament_entries" ADD CONSTRAINT "tournament_entries_prize_payout_tx_id_ledger_transactions_id_fk" FOREIGN KEY ("prize_payout_tx_id") REFERENCES "public"."ledger_transactions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tournament_entries_prize_due_idx" ON "tournament_entries" USING btree ("prize_status","prize_release_after");