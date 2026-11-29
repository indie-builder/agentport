import { repo } from '@agentport/db';
import type { SQL } from 'bun';
import type { Config } from '../../config.js';
import { closeSessionSandboxes } from '../../queue/session-cleanup.js';

const DELETION_HOLD_TIMEOUT_MS = 40_000;

export async function deleteConversationWithSandboxes(input: {
  client: SQL;
  redisUrl: string;
  deletion: repo.chat.ConversationDeletionInput;
  sessionCleanupTimeoutMs?: number | undefined;
}): Promise<repo.chat.ConversationDeletionSnapshot | null> {
  return repo.locks.withAdvisoryLock(
    input.client,
    repo.locks.AGENT_BINDINGS_LOCK_KEY,
    async (lockedDb) => {
      const snapshot = await repo.chat.prepareConversationDeletion(lockedDb, input.deletion);
      if (snapshot === null) return null;
      await closeSessionSandboxes({
        redisUrl: input.redisUrl,
        targets: snapshot.targets,
        ...(input.sessionCleanupTimeoutMs === undefined
          ? {}
          : { timeoutMs: input.sessionCleanupTimeoutMs }),
      });
      const deleted = await repo.chat.deleteConversation(lockedDb, {
        ...input.deletion,
        expected: snapshot,
      });
      return deleted ? snapshot : null;
    },
    DELETION_HOLD_TIMEOUT_MS,
  );
}

export function deleteCreatedConversation(
  context: { client: SQL; config: Config },
  conversationId: string,
  businessId: string,
): Promise<unknown> {
  return deleteConversationWithSandboxes({
    client: context.client,
    redisUrl: context.config.REDIS_URL,
    deletion: { id: conversationId, access: { businessId, scopes: ['own_data'] } },
  });
}
