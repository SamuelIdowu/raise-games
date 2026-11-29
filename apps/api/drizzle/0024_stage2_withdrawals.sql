CREATE TABLE "deposit_channels" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"currency" text NOT NULL,
	"reference" text NOT NULL,
	"bank_name" text NOT NULL,
	"account_number" text NOT NULL,
	"account_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payout_destinations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"bank_code" text NOT NULL,
	"bank_name" text,
	"account_number_enc" text NOT NULL,
	"account_fingerprint" text NOT NULL,
	"account_last4" text NOT NULL,
	"account_name" text NOT NULL,
	"name_match" text NOT NULL,
	"usable_after" timestamp with time zone NOT NULL,
	"removed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "withdrawal_limit_rules" (
	"id" uuid PRIMARY KEY NOT NULL,
	"scope" text NOT NULL,
	"key" text NOT NULL,
	"currency" text NOT NULL,
	"min_minor" bigint NOT NULL,
	"max_per_request_minor" bigint NOT NULL,
	"daily_max_minor" bigint NOT NULL,
	"monthly_max_minor" bigint NOT NULL,
	"review_threshold_minor" bigint NOT NULL,
	"second_approver_threshold_minor" bigint NOT NULL,
	"destination_cooldown_hours" integer DEFAULT 24 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"active" boolean DEFAULT false NOT NULL,
	"created_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "withdrawals" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"destination_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"currency" text NOT NULL,
	"amount_minor" bigint NOT NULL,
	"status" text DEFAULT 'requested' NOT NULL,
	"review_reasons" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"needs_second_approver" boolean DEFAULT false NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_transaction_id" uuid,
	"settle_transaction_id" uuid,
	"provider_reference" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"failure_reason" text,
	"approved_by_id" uuid,
	"second_approved_by_id" uuid,
	"decided_by_id" uuid,
	"decision_note" text,
	"paid_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "verified_name" text;--> statement-breakpoint
ALTER TABLE "deposit_channels" ADD CONSTRAINT "deposit_channels_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payout_destinations" ADD CONSTRAINT "payout_destinations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawal_limit_rules" ADD CONSTRAINT "withdrawal_limit_rules_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_destination_id_payout_destinations_id_fk" FOREIGN KEY ("destination_id") REFERENCES "public"."payout_destinations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_request_transaction_id_ledger_transactions_id_fk" FOREIGN KEY ("request_transaction_id") REFERENCES "public"."ledger_transactions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_settle_transaction_id_ledger_transactions_id_fk" FOREIGN KEY ("settle_transaction_id") REFERENCES "public"."ledger_transactions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_approved_by_id_users_id_fk" FOREIGN KEY ("approved_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_second_approved_by_id_users_id_fk" FOREIGN KEY ("second_approved_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_decided_by_id_users_id_fk" FOREIGN KEY ("decided_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "deposit_channels_user_provider_uq" ON "deposit_channels" USING btree ("user_id","provider","currency");--> statement-breakpoint
CREATE UNIQUE INDEX "deposit_channels_provider_reference_uq" ON "deposit_channels" USING btree ("provider","reference");--> statement-breakpoint
CREATE INDEX "payout_destinations_user_idx" ON "payout_destinations" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payout_destinations_active_uq" ON "payout_destinations" USING btree ("user_id","bank_code","account_fingerprint") WHERE "payout_destinations"."removed_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "withdrawal_limit_rules_uq" ON "withdrawal_limit_rules" USING btree ("scope","key","currency","version");--> statement-breakpoint
CREATE UNIQUE INDEX "withdrawals_user_key_uq" ON "withdrawals" USING btree ("user_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "withdrawals_status_idx" ON "withdrawals" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "withdrawals_user_idx" ON "withdrawals" USING btree ("user_id","created_at");--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_status_ck" CHECK ("status" IN ('requested', 'review', 'approved', 'processing', 'paid', 'failed', 'rejected', 'reversed'));--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_amount_ck" CHECK ("amount_minor" > 0);--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_currency_ck" CHECK ("currency" ~ '^[A-Z]{3}$');--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_second_approver_ck" CHECK ("second_approved_by_id" IS NULL OR "second_approved_by_id" <> "approved_by_id");--> statement-breakpoint
ALTER TABLE "payout_destinations" ADD CONSTRAINT "payout_destinations_name_match_ck" CHECK ("name_match" IN ('match', 'mismatch', 'unknown'));--> statement-breakpoint
ALTER TABLE "deposit_channels" ADD CONSTRAINT "deposit_channels_currency_ck" CHECK ("currency" ~ '^[A-Z]{3}$');--> statement-breakpoint
ALTER TABLE "withdrawal_limit_rules" ADD CONSTRAINT "withdrawal_limit_rules_scope_ck" CHECK ("scope" IN ('tier', 'default'));--> statement-breakpoint
ALTER TABLE "withdrawal_limit_rules" ADD CONSTRAINT "withdrawal_limit_rules_amounts_ck" CHECK ("min_minor" > 0 AND "max_per_request_minor" >= "min_minor" AND "daily_max_minor" >= "max_per_request_minor" AND "monthly_max_minor" >= "daily_max_minor" AND "review_threshold_minor" > 0 AND "second_approver_threshold_minor" >= "review_threshold_minor" AND "destination_cooldown_hours" >= 0);--> statement-breakpoint
ALTER TABLE "withdrawal_limit_rules" ADD CONSTRAINT "withdrawal_limit_rules_currency_ck" CHECK ("currency" ~ '^[A-Z]{3}$');
