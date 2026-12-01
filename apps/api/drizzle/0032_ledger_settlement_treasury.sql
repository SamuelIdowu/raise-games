-- Reconciliation: a provider's wallet holds only settled money. Deposits wait in
-- `provider_settlement` until the provider's settlement callback moves them to its wallet
-- (`provider_clearing`) or to the platform's bank (`platform_treasury`), and money the
-- platform moves between its bank and the wallet is booked against `platform_treasury`.
ALTER TABLE "ledger_accounts" DROP CONSTRAINT "ledger_accounts_type_ck";--> statement-breakpoint
ALTER TABLE "ledger_accounts" ADD CONSTRAINT "ledger_accounts_type_ck" CHECK ("account_type" IN ('user_available', 'user_held', 'user_pending', 'user_withdrawing', 'platform_fee', 'platform_expense', 'platform_treasury', 'provider_clearing', 'provider_settlement'));--> statement-breakpoint
ALTER TABLE "ledger_transactions" DROP CONSTRAINT "ledger_transactions_kind_ck";--> statement-breakpoint
ALTER TABLE "ledger_transactions" ADD CONSTRAINT "ledger_transactions_kind_ck" CHECK ("kind" IN ('hold', 'release', 'refund', 'payout', 'deposit', 'withdrawal', 'withdrawal_request', 'withdrawal_return', 'reversal', 'adjustment', 'provider_fee', 'settlement', 'treasury_transfer'));
