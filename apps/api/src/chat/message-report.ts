import { BadRequestException, NotFoundException } from '@nestjs/common';
import { and, desc, eq, gt, lt, or } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { db, schema } from '../db/client';
import type { ReportReason } from './chat.service';

/**
 * Reports a DM or community-room message. Same table and queue as match-chat reports, plus a
 * frozen snapshot of the surrounding conversation for the moderator. Idempotent per reporter.
 * Audited. The caller has already checked access to the conversation.
 */
export async function reportConversationMessage(
  scope: 'dm' | 'room',
  reporterId: string,
  conversationId: string,
  messageId: string,
  input: { reason: ReportReason; note?: string },
  ip?: string,
): Promise<{ reportId: string | null; alreadyReported: boolean }> {
  const m = schema.messages;
  const [message] = await db
    .select()
    .from(m)
    .where(and(eq(m.conversationId, conversationId), eq(m.id, messageId)))
    .limit(1);
  if (!message) throw new NotFoundException('Message not found');
  if (message.kind === 'system')
    throw new BadRequestException('System messages cannot be reported');
  if (message.senderId === reporterId)
    throw new BadRequestException('You cannot report your own message');

  const [beforeRows, afterRows] = await Promise.all([
    db
      .select()
      .from(m)
      .where(
        and(
          eq(m.conversationId, conversationId),
          or(
            lt(m.createdAt, message.createdAt),
            and(eq(m.createdAt, message.createdAt), lt(m.id, message.id)),
          ),
        ),
      )
      .orderBy(desc(m.createdAt), desc(m.id))
      .limit(10),
    db
      .select()
      .from(m)
      .where(
        and(
          eq(m.conversationId, conversationId),
          or(
            gt(m.createdAt, message.createdAt),
            and(eq(m.createdAt, message.createdAt), gt(m.id, message.id)),
          ),
        ),
      )
      .orderBy(m.createdAt, m.id)
      .limit(5),
  ]);
  const context = [...beforeRows.reverse(), message, ...afterRows].map((r) => ({
    id: r.id,
    senderId: r.senderId,
    kind: r.kind,
    body: r.body,
    createdAt: r.createdAt.toISOString(),
    reported: r.id === message.id,
  }));

  const reportId = uuidv7();
  const created = await db.transaction(async (tx) => {
    const inserted = await tx
      .insert(schema.messageReports)
      .values({
        id: reportId,
        messageId,
        messageCreatedAt: message.createdAt,
        conversationId,
        reporterId,
        reason: input.reason,
        note: input.note ?? null,
        bodySnapshot: message.body,
      })
      .onConflictDoNothing({
        target: [schema.messageReports.messageId, schema.messageReports.reporterId],
      })
      .returning({ id: schema.messageReports.id });
    if (inserted.length === 0) return false;
    await tx.insert(schema.messageReportContexts).values({ reportId, messages: context });
    await tx.insert(schema.outboxEvents).values({
      id: uuidv7(),
      type: 'message.reported',
      subjectId: messageId,
      payload: { scope, reportId, messageId, conversationId, reporterId, reason: input.reason },
    });
    await tx.insert(schema.auditLog).values({
      id: uuidv7(),
      actorId: reporterId,
      action: `${scope}.reported`,
      objectType: 'message',
      objectId: messageId,
      after: { reportId, conversationId, reason: input.reason },
      ip: ip ?? null,
    });
    return true;
  });
  return created ? { reportId, alreadyReported: false } : { reportId: null, alreadyReported: true };
}
