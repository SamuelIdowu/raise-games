CREATE TABLE "kyc_sessions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"level" text NOT NULL,
	"reference" text NOT NULL,
	"url" text,
	"status" text DEFAULT 'started' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "limit_settings" ADD COLUMN "daily_deposit_limit_minor" bigint;--> statement-breakpoint
ALTER TABLE "limit_settings" ADD COLUMN "weekly_deposit_limit_minor" bigint;--> statement-breakpoint
ALTER TABLE "limit_settings" ADD COLUMN "monthly_deposit_limit_minor" bigint;--> statement-breakpoint
ALTER TABLE "limit_settings" ADD COLUMN "pending_deposit_limits" jsonb;--> statement-breakpoint
ALTER TABLE "limit_settings" ADD COLUMN "pending_deposit_effective_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "kyc_sessions" ADD CONSTRAINT "kyc_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "kyc_sessions_provider_reference_uq" ON "kyc_sessions" USING btree ("provider","reference");--> statement-breakpoint
CREATE INDEX "kyc_sessions_user_idx" ON "kyc_sessions" USING btree ("user_id","created_at");--> statement-breakpoint
ALTER TABLE "limit_settings" ADD CONSTRAINT "limit_settings_deposit_limits_ck" CHECK (
  coalesce("daily_deposit_limit_minor", 0) >= 0
  AND coalesce("weekly_deposit_limit_minor", 0) >= 0
  AND coalesce("monthly_deposit_limit_minor", 0) >= 0
);--> statement-breakpoint
ALTER TABLE "kyc_sessions" ADD CONSTRAINT "kyc_sessions_level_ck" CHECK ("level" IN ('tier2', 'tier3'));--> statement-breakpoint
ALTER TABLE "kyc_sessions" ADD CONSTRAINT "kyc_sessions_status_ck" CHECK ("status" IN ('started', 'verified', 'rejected'));
