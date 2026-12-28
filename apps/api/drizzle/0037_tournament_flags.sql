-- Tournament switches were never seeded, so the Flags page had nothing to turn on. They ship
-- off; rows that already exist keep their setting.
INSERT INTO "feature_flags" ("id", "key", "stage", "jurisdiction", "enabled")
SELECT gen_random_uuid(), k.key, s.stage, NULL, false
FROM (VALUES ('tournaments'), ('player_hosted_tournaments'), ('paid_tournaments')) AS k(key)
CROSS JOIN (VALUES ('1'), ('2'), ('3')) AS s(stage)
WHERE NOT EXISTS (
  SELECT 1 FROM "feature_flags" f
  WHERE f.key = k.key AND f.stage = s.stage AND f.jurisdiction IS NULL
);
