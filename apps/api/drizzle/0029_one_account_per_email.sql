-- One account per confirmed email. Earlier duplicates keep the address but lose the
-- confirmation, so the oldest account holds it and the index below can be built.
UPDATE "users" SET "email_verified_at" = NULL, "updated_at" = now()
WHERE "id" IN (
  SELECT "id" FROM (
    SELECT "id", row_number() OVER (
      PARTITION BY lower("email") ORDER BY "email_verified_at", "created_at", "id"
    ) AS rn
    FROM "users"
    WHERE "email" IS NOT NULL AND "email_verified_at" IS NOT NULL AND "deleted_at" IS NULL
  ) ranked
  WHERE rn > 1
);--> statement-breakpoint
CREATE UNIQUE INDEX "users_verified_email_uq" ON "users" USING btree (lower("email")) WHERE "users"."email_verified_at" IS NOT NULL AND "users"."deleted_at" IS NULL;
