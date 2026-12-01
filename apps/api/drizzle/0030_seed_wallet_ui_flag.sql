-- The wallet screens and every /me/wallet and /me/kyc endpoint check `wallet_ui`, but no
-- migration created it, and a missing flag reads as off, so the wallet could never be opened
-- (the admin flags page only toggles existing rows). Seeded on for every state in stages 1
-- and 2 (owner decision 2026-12-01: the wallet is visible to all players); an admin can turn
-- it off per stage. Stage 1 still only ever uses the mock provider (ProviderRegistry), and
-- staking stays closed until `real_money_stakes` and an active fee schedule allow it.
INSERT INTO "feature_flags" ("id", "key", "stage", "jurisdiction", "enabled")
SELECT v.id::uuid, v.key, v.stage, NULL, true
FROM (VALUES
  ('01a1f000-0000-7000-8000-000000000501', 'wallet_ui', '1'),
  ('01a1f000-0000-7000-8000-000000000502', 'wallet_ui', '2')
) AS v(id, key, stage)
WHERE NOT EXISTS (
  SELECT 1 FROM "feature_flags" f
  WHERE f.key = v.key AND f.stage = v.stage AND f.jurisdiction IS NULL
);
