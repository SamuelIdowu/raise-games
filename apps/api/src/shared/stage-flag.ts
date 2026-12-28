import { and, eq, isNull } from 'drizzle-orm';
import { db, schema } from '../db/client';

/**
 * A nationwide feature flag for the running stage. No row, or a disabled row, means off.
 * Read on every request (one indexed lookup) so an admin toggle applies at once.
 */
export async function stageFlagEnabled(key: string): Promise<boolean> {
  const f = schema.featureFlags;
  const [row] = await db
    .select({ enabled: f.enabled })
    .from(f)
    .where(and(eq(f.key, key), eq(f.stage, process.env.APP_STAGE ?? '1'), isNull(f.jurisdiction)))
    .limit(1);
  return row?.enabled ?? false;
}
