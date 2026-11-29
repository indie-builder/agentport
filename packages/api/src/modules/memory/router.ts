import { memoryContract } from '@agentport/contract/memory';
import { AGENT_SELECTION_MISSING_MESSAGE, fail } from '@agentport/core';
import { repo, schema } from '@agentport/db';
import {
  INDEX_FILE_NAME,
  MEMORY_ROLLBACK_STALE_MESSAGE,
  MEMORY_VERSION_NOT_FOUND_MESSAGE,
  type MemoryReviewTarget,
  memoryReviewTargetSchema,
  PERSONAL_MEMORY_STALE_MESSAGE,
} from '@agentport/shared';
import { implement } from '@orpc/server';
import { and, eq } from 'drizzle-orm';
import { authorizeObject, requireUser } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { cursorOption } from '../../http/pagination.js';
import { mapCursorPage } from '../../http/route-helpers.js';
import { requireAgentSlug, writeMemoryTarget } from './changes.js';
import {
  buildMemoryAssembly,
  buildMemoryOverview,
  countMemoryTopics,
  type MemoryReadInput,
} from './overview.js';
import { listPersonalMemoryVersions, readPersonalMemory, writePersonalMemory } from './personal.js';

const os = implement(memoryContract).$context<RequestContext>();

async function readAgentMemoryContext(
  context: RequestContext,
  agentId: string,
): Promise<MemoryReadInput> {
  await authorizeObject(
    context,
    'agents.memory.read',
    { agentId },
    AGENT_SELECTION_MISSING_MESSAGE,
  );
  return {
    db: context.db,
    workspacesDir: context.config.WORKSPACES_DIR,
    agentId,
    slug: await requireAgentSlug(context.db, agentId),
    businessId: requireUser(context).businessId,
  };
}

const ROLLBACK_TARGET_AUTH: {
  [K in MemoryReviewTarget['kind']]: (
    context: RequestContext,
    change: repo.memoryChanges.MemoryChangeRow,
    target: Extract<MemoryReviewTarget, { kind: K }>,
  ) => Promise<void>;
} = {
  personal: (context, change) =>
    authorizeObject(
      context,
      'personal_memory.write',
      { objectId: change.id, createdBy: change.businessId, privateContent: true },
      MEMORY_VERSION_NOT_FOUND_MESSAGE,
    ),
  agent_memory: (context, _change, target) =>
    authorizeObject(
      context,
      'agents.memory.write',
      { agentId: target.agentId },
      AGENT_SELECTION_MISSING_MESSAGE,
    ),
  agent_rule: (context, _change, target) =>
    authorizeObject(
      context,
      'agents.rules.write',
      { agentId: target.agentId },
      AGENT_SELECTION_MISSING_MESSAGE,
    ),
};

export const memoryRouter = os.router({
  readPersonal: os.readPersonal.handler(async ({ context }) =>
    readPersonalMemory(context.db, requireUser(context).businessId),
  ),
  writePersonal: os.writePersonal.handler(async ({ input, context }) => {
    const saved = await writePersonalMemory({
      db: context.db,
      client: context.client,
      workspacesDir: context.config.WORKSPACES_DIR,
      businessId: requireUser(context).businessId,
      content: input.body.content,
      expectedRevision: input.body.expectedRevision,
      logger: context.log,
    });
    if (saved === null) fail('CONFLICT', PERSONAL_MEMORY_STALE_MESSAGE);
    return saved;
  }),
  personalVersions: os.personalVersions.handler(async ({ input, context }) =>
    listPersonalMemoryVersions(context.db, requireUser(context).businessId, {
      limit: input.query.limit,
      ...cursorOption(input.query.cursor),
    }),
  ),
  agentFileVersions: os.agentFileVersions.handler(async ({ input, context }) => {
    await authorizeObject(
      context,
      'agents.memory.read',
      { agentId: input.params.id },
      AGENT_SELECTION_MISSING_MESSAGE,
    );
    await requireAgentSlug(context.db, input.params.id);
    return mapCursorPage(
      await repo.memoryChanges.listFilteredPage(context.db, {
        agentId: input.params.id,
        kind: 'agent_memory',
        name: input.params.name,
        includeIndexChanges: input.params.name === INDEX_FILE_NAME,
        limit: input.query.limit,
        ...cursorOption(input.query.cursor),
      }),
      repo.memoryChanges.toMemoryChange,
    );
  }),
  agentRuleVersions: os.agentRuleVersions.handler(async ({ input, context }) => {
    await authorizeObject(
      context,
      'agents.rules.read',
      { agentId: input.params.id },
      AGENT_SELECTION_MISSING_MESSAGE,
    );
    await requireAgentSlug(context.db, input.params.id);
    return mapCursorPage(
      await repo.memoryChanges.listFilteredPage(context.db, {
        agentId: input.params.id,
        kind: 'agent_rule',
        slug: input.params.slug,
        limit: input.query.limit,
        ...cursorOption(input.query.cursor),
      }),
      repo.memoryChanges.toMemoryChange,
    );
  }),
  agentMemoryOverview: os.agentMemoryOverview.handler(async ({ input, context }) =>
    buildMemoryOverview(await readAgentMemoryContext(context, input.params.id)),
  ),
  agentMemoryAssembly: os.agentMemoryAssembly.handler(async ({ input, context }) =>
    buildMemoryAssembly(await readAgentMemoryContext(context, input.params.id)),
  ),
  updateAgentMemoryPolicy: os.updateAgentMemoryPolicy.handler(async ({ input, context }) => {
    await authorizeObject(
      context,
      'agents.memory.write',
      { agentId: input.params.id },
      AGENT_SELECTION_MISSING_MESSAGE,
    );
    const current = await repo.agents.getAgentMemoryPolicy(context.db, input.params.id);
    if (current === null) fail('NOT_FOUND', AGENT_SELECTION_MISSING_MESSAGE);
    const slug = await requireAgentSlug(context.db, input.params.id);
    const topics = await countMemoryTopics(context.config.WORKSPACES_DIR, slug);
    if (input.body.policy.topicLimit < topics) {
      fail(
        'CONFLICT',
        `现有 ${topics} 个主题超过上限 ${input.body.policy.topicLimit}，请先合并或删除`,
      );
    }
    const updated = await repo.agentVersions.retryOnVersionConflict(() =>
      context.db.transaction(async (tx) => {
        const ok = await repo.agents.updateAgentMemoryPolicy(
          tx,
          input.params.id,
          input.body.policy,
        );
        if (!ok) return false;
        await repo.agentDefinitions.recordDraftVersionTx(tx, input.params.id, null);
        return true;
      }),
    );
    if (!updated) fail('NOT_FOUND', AGENT_SELECTION_MISSING_MESSAGE);
    await repo.audit.writeAudit(context.db, context.log, {
      actor: requireUser(context).businessId,
      action: 'agent.memory.policy.updated',
      target: input.params.id,
      input: {
        agentId: input.params.id,
        before: current,
        after: input.body.policy,
      },
      status: 'ok',
      requestId: context.requestId,
    });
    return { policy: input.body.policy };
  }),
  rollback: os.rollback.handler(async ({ input, context }) => {
    const businessId = requireUser(context).businessId;
    const [change] = await context.db
      .select()
      .from(schema.memoryChanges)
      .where(
        and(
          eq(schema.memoryChanges.id, input.params.id),
          eq(schema.memoryChanges.businessId, businessId),
        ),
      )
      .limit(1);
    if (!change) fail('NOT_FOUND', MEMORY_VERSION_NOT_FOUND_MESSAGE);
    const target = memoryReviewTargetSchema.safeParse(change.target);
    if (!target.success) fail('INVALID_INPUT', '记忆版本的目标非法，无法回滚');
    await ROLLBACK_TARGET_AUTH[target.data.kind](context, change, target.data as never);
    const reverse = await writeMemoryTarget(context.db, {
      client: context.client,
      workspacesDir: context.config.WORKSPACES_DIR,
      businessId: change.businessId,
      target: target.data,
      before: change.after,
      after: change.before,
      reversesChangeId: change.id,
    });
    if (!reverse) fail('CONFLICT', MEMORY_ROLLBACK_STALE_MESSAGE);
    return repo.memoryChanges.toMemoryChange(reverse);
  }),
});
