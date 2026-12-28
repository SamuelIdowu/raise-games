ALTER TYPE "public"."conversation_scope" ADD VALUE 'room';--> statement-breakpoint
ALTER TABLE "conversation_participants" ADD COLUMN "silenced_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "game_id" uuid;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "removed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_game_id_games_id_fk" FOREIGN KEY ("game_id") REFERENCES "public"."games"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "conversations_game_uq" ON "conversations" USING btree ("game_id");--> statement-breakpoint
-- Community rooms ship off. An admin turns them on from the Flags page once moderators are
-- ready; while off, every /rooms route and community screen answers 404.
INSERT INTO "feature_flags" ("id", "key", "stage", "jurisdiction", "enabled")
SELECT gen_random_uuid(), 'community.rooms', s.stage, NULL, false
FROM (VALUES ('1'), ('2'), ('3')) AS s(stage)
WHERE NOT EXISTS (
  SELECT 1 FROM "feature_flags" f
  WHERE f.key = 'community.rooms' AND f.stage = s.stage AND f.jurisdiction IS NULL
);
