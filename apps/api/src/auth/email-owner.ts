import { and, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { db, schema } from '../db/client';
import type { Tx } from '../db/tx';

/**
 * One confirmed email per account. An address someone has confirmed belongs to that account
 * alone; an unconfirmed one claims nothing, since its owner never proved it. The database
 * backs this with `users_verified_email_uq`.
 */
export const EMAIL_IN_USE = {
  code: 'email_in_use',
  message: 'Another RAISE account already uses this email.',
} as const;

/** The active account that has confirmed `email` (lower-cased), other than `exceptUserId`. */
export async function confirmedEmailOwner(
  email: string,
  exceptUserId?: string,
  q: Tx | typeof db = db,
): Promise<string | null> {
  const [row] = await q
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(
      and(
        sql`lower(${schema.users.email}) = ${email.toLowerCase()}`,
        isNotNull(schema.users.emailVerifiedAt),
        isNull(schema.users.deletedAt),
        exceptUserId ? ne(schema.users.id, exceptUserId) : undefined,
      ),
    )
    .limit(1);
  return row?.id ?? null;
}

/** True when `error` is Postgres refusing a second confirmed copy of an email. */
export function isConfirmedEmailConflict(error: unknown): boolean {
  for (
    let e = error as { code?: unknown; constraint?: unknown; cause?: unknown } | undefined;
    e;
    e = e.cause as typeof e
  ) {
    if (e.code === '23505' && e.constraint === 'users_verified_email_uq') return true;
  }
  return false;
}
