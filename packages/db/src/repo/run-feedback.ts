import { and, asc, eq, isNull } from 'drizzle-orm';
import type { DbHandle } from '../client.js';
import { newId } from '../id.js';
import { messages, runFeedback } from '../schema.js';
import { firstOrNull, getById, insertOne } from './crud.js';

export type RunFeedbackRow = typeof runFeedback.$inferSelect;
export type CreateRunFeedbackInput = Omit<typeof runFeedback.$inferInsert, 'id' | 'createdAt'>;

export async function createRunFeedback(
  db: DbHandle,
  input: CreateRunFeedbackInput,
): Promise<RunFeedbackRow> {
  return insertOne(
    await db
      .insert(runFeedback)
      .values({ id: newId('runFeedback'), ...input })
      .returning(),
    'run feedback',
  );
}

export async function listRunFeedback(db: DbHandle, runId: string): Promise<RunFeedbackRow[]> {
  return db
    .select()
    .from(runFeedback)
    .where(eq(runFeedback.runId, runId))
    .orderBy(asc(runFeedback.createdAt), asc(runFeedback.id));
}

export function getRunFeedback(db: DbHandle, id: string): Promise<RunFeedbackRow | null> {
  return getById(db, runFeedback, id);
}

export async function setRunFeedbackEvalCase(
  db: DbHandle,
  id: string,
  evalCaseId: string,
): Promise<RunFeedbackRow | null> {
  return firstOrNull(
    await db
      .update(runFeedback)
      .set({ evalCaseId })
      .where(and(eq(runFeedback.id, id), isNull(runFeedback.evalCaseId)))
      .returning(),
  );
}

export async function getRunMessage(
  db: DbHandle,
  runId: string,
  messageId: string,
): Promise<{ id: string } | null> {
  return firstOrNull(
    await db
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(eq(messages.id, messageId), eq(messages.runId, runId), eq(messages.role, 'assistant')),
      )
      .limit(1),
  );
}
