CREATE TABLE "kyc_identities" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"id_type" text NOT NULL,
	"id_number_enc" text NOT NULL,
	"id_last4" text NOT NULL,
	"date_of_birth" text NOT NULL,
	"provider" text NOT NULL,
	"verified_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "withdrawals" ADD COLUMN "provider_fee_minor" bigint;--> statement-breakpoint
ALTER TABLE "kyc_identities" ADD CONSTRAINT "kyc_identities_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_accounts" DROP CONSTRAINT "ledger_accounts_type_ck";--> statement-breakpoint
ALTER TABLE "ledger_accounts" ADD CONSTRAINT "ledger_accounts_type_ck" CHECK ("account_type" IN ('user_available', 'user_held', 'user_pending', 'user_withdrawing', 'platform_fee', 'platform_expense', 'provider_clearing'));--> statement-breakpoint
ALTER TABLE "ledger_transactions" DROP CONSTRAINT "ledger_transactions_kind_ck";--> statement-breakpoint
ALTER TABLE "ledger_transactions" ADD CONSTRAINT "ledger_transactions_kind_ck" CHECK ("kind" IN ('hold', 'release', 'refund', 'payout', 'deposit', 'withdrawal', 'withdrawal_request', 'withdrawal_return', 'reversal', 'adjustment', 'provider_fee'));--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_provider_fee_ck" CHECK ("provider_fee_minor" IS NULL OR "provider_fee_minor" >= 0);--> statement-breakpoint
ALTER TABLE "kyc_identities" ADD CONSTRAINT "kyc_identities_id_type_ck" CHECK ("id_type" IN ('bvn', 'nin'));--> statement-breakpoint
ALTER TABLE "kyc_identities" ADD CONSTRAINT "kyc_identities_dob_ck" CHECK ("date_of_birth" ~ '^\d{4}-\d{2}-\d{2}$');
