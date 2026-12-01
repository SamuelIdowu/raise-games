import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { AuthedUser } from '../auth/jwt-auth.guard';
import { db, schema } from '../db/client';

/**
 * Players asking to host tournaments (Stage 3). Staff approve or reject; an approved
 * organizer can create events, which still go through review before they open.
 */
@Injectable()
export class OrganizersService {
  async apply(userId: string, pitch: string): Promise<{ id: string; status: string }> {
    const [live] = await db
      .select({ id: schema.organizerApplications.id, status: schema.organizerApplications.status })
      .from(schema.organizerApplications)
      .where(
        and(
          eq(schema.organizerApplications.userId, userId),
          inArray(schema.organizerApplications.status, ['pending', 'approved']),
        ),
      );
    if (live) return live;
    const id = uuidv7();
    await db.transaction(async (tx) => {
      await tx.insert(schema.organizerApplications).values({ id, userId, pitch });
      await tx.insert(schema.outboxEvents).values({
        id: uuidv7(),
        type: 'organizer.applied',
        subjectId: id,
        payload: { applicationId: id, userId },
      });
    });
    return { id, status: 'pending' };
  }

  /** The player's latest application, if any. */
  async mine(userId: string) {
    const [row] = await db
      .select({
        id: schema.organizerApplications.id,
        status: schema.organizerApplications.status,
        pitch: schema.organizerApplications.pitch,
        reviewNote: schema.organizerApplications.reviewNote,
        createdAt: schema.organizerApplications.createdAt,
      })
      .from(schema.organizerApplications)
      .where(eq(schema.organizerApplications.userId, userId))
      .orderBy(desc(schema.organizerApplications.createdAt))
      .limit(1);
    return row ? { ...row, createdAt: row.createdAt.toISOString() } : null;
  }

  async list(status: string) {
    const rows = await db
      .select({
        id: schema.organizerApplications.id,
        userId: schema.organizerApplications.userId,
        displayName: schema.users.displayName,
        status: schema.organizerApplications.status,
        pitch: schema.organizerApplications.pitch,
        reviewNote: schema.organizerApplications.reviewNote,
        createdAt: schema.organizerApplications.createdAt,
        reviewedAt: schema.organizerApplications.reviewedAt,
      })
      .from(schema.organizerApplications)
      .innerJoin(schema.users, eq(schema.users.id, schema.organizerApplications.userId))
      .where(eq(schema.organizerApplications.status, status))
      .orderBy(desc(schema.organizerApplications.createdAt))
      .limit(100);
    return {
      items: rows.map((r) => ({
        ...r,
        createdAt: r.createdAt.toISOString(),
        reviewedAt: r.reviewedAt?.toISOString() ?? null,
      })),
    };
  }

  /** approve | reject a pending application, or revoke an approved one. */
  async review(
    staff: AuthedUser,
    id: string,
    decision: 'approve' | 'reject' | 'revoke',
    note?: string,
  ): Promise<{ status: string }> {
    return db.transaction(async (tx) => {
      const [app] = await tx
        .select()
        .from(schema.organizerApplications)
        .where(eq(schema.organizerApplications.id, id))
        .for('update');
      if (!app) throw new NotFoundException('Application not found');
      const from = decision === 'revoke' ? 'approved' : 'pending';
      if (app.status !== from)
        throw new ConflictException(`Only ${from} applications can be changed this way.`);
      const status =
        decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : 'revoked';
      const now = new Date();
      await tx
        .update(schema.organizerApplications)
        .set({
          status,
          reviewedById: staff.sub,
          reviewedAt: now,
          reviewNote: note ?? null,
          updatedAt: now,
        })
        .where(eq(schema.organizerApplications.id, id));
      await tx.insert(schema.auditLog).values({
        id: uuidv7(),
        actorId: staff.sub,
        action: `organizer.${status}`,
        objectType: 'organizer_application',
        objectId: id,
        before: { status: app.status },
        after: { status, note: note ?? null },
      });
      await tx.insert(schema.outboxEvents).values({
        id: uuidv7(),
        type: 'organizer.reviewed',
        subjectId: id,
        payload: { applicationId: id, userId: app.userId, status, note: note ?? null },
      });
      return { status };
    });
  }
}
