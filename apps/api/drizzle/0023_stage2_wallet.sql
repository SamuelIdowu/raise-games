CREATE TABLE "payout_releases" (
	"id" uuid PRIMARY KEY NOT NULL,
	"match_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"currency" text NOT NULL,
	"amount_minor" bigint NOT NULL,
	"settle_transaction_id" uuid NOT NULL,
	"release_after" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"payout_transaction_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "payout_releases" ADD CONSTRAINT "payout_releases_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payout_releases" ADD CONSTRAINT "payout_releases_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payout_releases" ADD CONSTRAINT "payout_releases_settle_transaction_id_ledger_transactions_id_fk" FOREIGN KEY ("settle_transaction_id") REFERENCES "public"."ledger_transactions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payout_releases" ADD CONSTRAINT "payout_releases_payout_transaction_id_ledger_transactions_id_fk" FOREIGN KEY ("payout_transaction_id") REFERENCES "public"."ledger_transactions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "payout_releases_settle_uq" ON "payout_releases" USING btree ("settle_transaction_id");--> statement-breakpoint
CREATE INDEX "payout_releases_due_idx" ON "payout_releases" USING btree ("status","release_after");--> statement-breakpoint
CREATE INDEX "payout_releases_match_idx" ON "payout_releases" USING btree ("match_id");--> statement-breakpoint
CREATE INDEX "payout_releases_user_idx" ON "payout_releases" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "ledger_entries_account_id_idx" ON "ledger_entries" USING btree ("account_id","id");--> statement-breakpoint
ALTER TABLE "ledger_accounts" DROP CONSTRAINT "ledger_accounts_type_ck";--> statement-breakpoint
ALTER TABLE "ledger_accounts" ADD CONSTRAINT "ledger_accounts_type_ck" CHECK ("account_type" IN ('user_available', 'user_held', 'user_pending', 'user_withdrawing', 'platform_fee', 'provider_clearing'));--> statement-breakpoint
ALTER TABLE "ledger_transactions" DROP CONSTRAINT "ledger_transactions_kind_ck";--> statement-breakpoint
ALTER TABLE "ledger_transactions" ADD CONSTRAINT "ledger_transactions_kind_ck" CHECK ("kind" IN ('hold', 'release', 'refund', 'payout', 'deposit', 'withdrawal', 'withdrawal_request', 'withdrawal_return', 'reversal', 'adjustment'));--> statement-breakpoint
ALTER TABLE "payout_releases" ADD CONSTRAINT "payout_releases_status_ck" CHECK ("status" IN ('pending', 'paid', 'cancelled'));--> statement-breakpoint
ALTER TABLE "payout_releases" ADD CONSTRAINT "payout_releases_amount_ck" CHECK ("amount_minor" > 0);--> statement-breakpoint
ALTER TABLE "payout_releases" ADD CONSTRAINT "payout_releases_currency_ck" CHECK ("currency" ~ '^[A-Z]{3}$');--> statement-breakpoint
ALTER TABLE "payout_releases" ADD CONSTRAINT "payout_releases_paid_ck" CHECK (("status" = 'paid') = ("payout_transaction_id" IS NOT NULL));
