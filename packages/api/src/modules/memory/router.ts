import { memoryContract } from '@agentport/contract/memory';
import { AGENT_SELECTION_MISSING_MESSAGE, fail } from '@agentport/core';
import { type Database, repo, schema } from '@agentport/db';
import {
  AGENT_MEMORY_MAX_BYTES,
  AGENT_MEMORY_MAX_LINES,
  type AgentMemoryAssembly,
  type AgentMemoryOverview,
  countMemoryLines,
  DEFAULT_MEMORY_POLICY,
  INDEX_FILE_NAME,
  MEMORY_CONTAINER_DIR,
  MEMORY_ROLLBACK_STALE_MESSAGE,
  MEMORY_TOPIC_STALE_DAYS,
  MEMORY_VERSION_NOT_FOUND_MESSAGE,
  type MemoryFile,
  type MemoryHealth,
  type MemoryPolicy,
  type MemoryReviewTarget,
  memoryIndexLinksFile,
  memoryReviewTargetSchema,
  PERSONAL_MEMORY_FILENAME,
  PERSONAL_MEMORY_MAX_CHARS,
  PERSONAL_MEMORY_STALE_MESSAGE,
  type PermissionId,
  USER_CONTAINER_DIR,
  WORKSPACE_CONTAINER_DIR,
} from '@agentport/shared';
import { implement } from '@orpc/server';
import { and, asc, eq } from 'drizzle-orm';
import { auditOk, authorizeObject, requireUser } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { cursorOption } from '../../http/pagination.js';
import { mapCursorPage } from '../../http/route-helpers.js';
import {
  countMemoryTopics,
  listPersonalMemoryVersions,
  readPersonalMemory,
  requireAgentSlug,
  writeMemoryTarget,
  writePersonalMemory,
} from './changes.js';
import { listMemoryFiles, readMemoryFile } from './memory-files.js';

const INDEX_LINES_NEAR = Math.ceil(AGENT_MEMORY_MAX_LINES * 0.9);
const INDEX_BYTES_NEAR = 22 * 1024;
const UNACCOUNTED_TOLERANCE_MS = 60_000;
const utf8Bytes = (c: string | null) => (c === null ? 0 : Buffer.byteLength(c, 'utf8'));
const topicsOf = (files: MemoryFile[]) => files.filter((f) => f.name !== INDEX_FILE_NAME);
const namedList = (names: string[], limit = 3) =>
  names.length > limit
    ? `${names.slice(0, limit).join('、')} 等 ${names.length} 个`
    : names.slice(0, limit).join('、');

const mh = (
  code: string,
  level: MemoryHealth['level'],
  title: string,
  detail: string,
): MemoryHealth => ({
  code,
  level,
  title,
  detail,
});

function buildHealth(input: {
  policy: MemoryPolicy;
  index: { present: boolean; lines: number; bytes: number };
  topics: { count: number; unlinked: string[]; stale: string[] };
  personalChars: number;
  unaccounted: number;
}): MemoryHealth[] {
  const { policy, index, topics, personalChars, unaccounted } = input;
  if (!policy.enabled) {
    return [
      mh(
        'policy_disabled',
        'ok',
        '专家记忆已停用',
        '该专家主会话运行时不挂载、不加载主会话记忆；子智能体记忆不受此开关约束。',
      ),
    ];
  }
  const health: MemoryHealth[] = [];
  if (!index.present)
    health.push(
      mh('index_missing', 'warn', '缺少记忆索引', '还没有 MEMORY.md，主题不会随运行自动加载。'),
    );
  const linesH =
    index.lines >= AGENT_MEMORY_MAX_LINES
      ? mh(
          'index_lines_full',
          'danger',
          '记忆索引超过行数上限',
          `MEMORY.md 共 ${index.lines} 行，上限 ${AGENT_MEMORY_MAX_LINES} 行。`,
        )
      : index.lines >= INDEX_LINES_NEAR
        ? mh(
            'index_lines_near',
            'warn',
            '记忆索引接近行数上限',
            `MEMORY.md 共 ${index.lines} 行，接近上限 ${AGENT_MEMORY_MAX_LINES} 行。`,
          )
        : null;
  const bytesH =
    index.bytes >= AGENT_MEMORY_MAX_BYTES
      ? mh(
          'index_bytes_full',
          'danger',
          '记忆索引超过大小上限',
          `MEMORY.md 共 ${index.bytes} 字节，上限 ${AGENT_MEMORY_MAX_BYTES} 字节。`,
        )
      : index.bytes >= INDEX_BYTES_NEAR
        ? mh(
            'index_bytes_near',
            'warn',
            '记忆索引接近大小上限',
            `MEMORY.md 共 ${index.bytes} 字节，接近上限 ${AGENT_MEMORY_MAX_BYTES} 字节。`,
          )
        : null;
  if (linesH || bytesH) {
    health.push(
      !linesH
        ? (bytesH as MemoryHealth)
        : !bytesH
          ? linesH
          : bytesH.level === 'danger' && linesH.level !== 'danger'
            ? bytesH
            : linesH,
    );
  }
  if (topics.unlinked.length > 0)
    health.push(
      mh(
        'topics_unlinked',
        'danger',
        '主题没有进入索引',
        `索引未链接：${namedList(topics.unlinked)}`,
      ),
    );
  if (topics.stale.length > 0)
    health.push(
      mh(
        'topics_stale',
        'warn',
        '主题长期未更新',
        `超过 ${MEMORY_TOPIC_STALE_DAYS} 天未更新：${namedList(topics.stale)}`,
      ),
    );
  if (topics.count > policy.topicLimit)
    health.push(
      mh(
        'topics_over_limit',
        'danger',
        '主题数量超过上限',
        `现有 ${topics.count} 个主题，上限 ${policy.topicLimit} 个。`,
      ),
    );
  else if (topics.count >= Math.ceil(policy.topicLimit * 0.9))
    health.push(
      mh(
        'topics_over_limit',
        'warn',
        '主题数量接近上限',
        `现有 ${topics.count} 个主题，上限 ${policy.topicLimit} 个。`,
      ),
    );
  if (personalChars >= Math.ceil(PERSONAL_MEMORY_MAX_CHARS * 0.9)) {
    health.push(
      mh(
        'personal_near_limit',
        'warn',
        '个人记忆接近上限',
        `当前用户个人记忆 ${personalChars} 个字符，上限 ${PERSONAL_MEMORY_MAX_CHARS} 个字符。`,
      ),
    );
  }
  if (unaccounted > 0) {
    health.push(
      mh(
        'unaccounted_changes',
        'warn',
        '存在未记账的记忆改动',
        `有 ${unaccounted} 个记忆文件的更新时间晚于最近一次平台写入，可能由模型直接写入。`,
      ),
    );
  }
  if (health.length === 0)
    health.push(
      mh('healthy', 'ok', '记忆状态正常', '索引、主题、规则与账本都没有需要处理的问题。'),
    );
  return health;
}

async function readAgentMemoryInputs(context: RequestContext, agentId: string) {
  await authorizeObject(
    context,
    'agents.memory.read',
    { agentId },
    AGENT_SELECTION_MISSING_MESSAGE,
  );
  const workspacesDir = context.config.WORKSPACES_DIR;
  const slug = await requireAgentSlug(context.db, agentId);
  const businessId = requireUser(context).businessId;
  const [policyRow, fileList, personal, rules] = await Promise.all([
    repo.agents.getAgentMemoryPolicy(context.db, agentId),
    listMemoryFiles(workspacesDir, slug),
    readPersonalMemory(context.db, businessId),
    context.db
      .select({
        slug: schema.agentRules.slug,
        content: schema.agentRules.content,
        globs: schema.agentRules.globs,
      })
      .from(schema.agentRules)
      .where(eq(schema.agentRules.agentId, agentId))
      .orderBy(asc(schema.agentRules.slug)),
  ]);
  const policy = policyRow ?? DEFAULT_MEMORY_POLICY;
  const files = fileList.files;
  const indexContent = files.some((f) => f.name === INDEX_FILE_NAME)
    ? ((await readMemoryFile(workspacesDir, slug, INDEX_FILE_NAME))?.content ?? null)
    : null;
  return {
    db: context.db,
    agentId,
    policy,
    files,
    indexContent,
    topics: topicsOf(files),
    personalChars: [...personal.content].length,
    rules,
  };
}

async function buildMemoryOverview(
  db: Database,
  data: Awaited<ReturnType<typeof readAgentMemoryInputs>>,
): Promise<AgentMemoryOverview> {
  const { agentId, policy, files, indexContent, topics, personalChars, rules } = data;
  const unlinked =
    indexContent === null
      ? []
      : topics.filter((t) => !memoryIndexLinksFile(indexContent, t.name)).map((t) => t.name);
  const staleBefore = Date.now() - MEMORY_TOPIC_STALE_DAYS * 86_400_000;
  const stale = topics
    .filter((t) => t.updatedAt !== null && Date.parse(t.updatedAt) < staleBefore)
    .map((t) => t.name);
  const [accountedAt, recentChanges, changesTotal] = await Promise.all([
    repo.memoryChanges.latestCreatedAtByTarget(db, agentId, 'agent_memory'),
    repo.memoryChanges.listFiltered(db, { agentId, kind: 'agent_memory', limit: 5 }),
    repo.memoryChanges.countFiltered(db, { agentId, kind: 'agent_memory' }),
  ]);
  const unaccounted = files
    .filter((f) => {
      const acc = accountedAt.get(f.name)?.getTime();
      return (
        acc === undefined ||
        (f.updatedAt === null ? 0 : Date.parse(f.updatedAt)) - acc > UNACCOUNTED_TOLERANCE_MS
      );
    })
    .map((f) => f.name);
  const index = {
    present: indexContent !== null,
    lines: indexContent === null ? 0 : countMemoryLines(indexContent),
    bytes: utf8Bytes(indexContent),
    maxLines: AGENT_MEMORY_MAX_LINES,
    maxBytes: AGENT_MEMORY_MAX_BYTES,
  };
  const topicStats = {
    count: topics.length,
    bytes: topics.reduce((t, x) => t + x.size, 0),
    unlinked,
    stale,
  };
  return {
    policy,
    index,
    topics: topicStats,
    rules: { count: rules.length, bytes: rules.reduce((t, r) => t + utf8Bytes(r.content), 0) },
    personal: { chars: personalChars, maxChars: PERSONAL_MEMORY_MAX_CHARS },
    unaccounted: { count: unaccounted.length, names: unaccounted },
    health: buildHealth({
      policy,
      index,
      topics: topicStats,
      personalChars,
      unaccounted: unaccounted.length,
    }),
    recentChanges: recentChanges.map((row) => {
      const line =
        (row.after.content ?? '')
          .split('\n')
          .find((l) => l.trim() !== '')
          ?.trim()
          .replace(/^#{1,6}\s*/, '') ?? '';
      return {
        name: row.target.kind === 'agent_memory' ? row.target.name : '',
        createdAt: row.createdAt.toISOString(),
        summary: [...line].slice(0, 120).join(''),
      };
    }),
    changesTotal,
  };
}

function buildMemoryAssembly(
  data: Awaited<ReturnType<typeof readAgentMemoryInputs>>,
): AgentMemoryAssembly {
  const { policy, indexContent, topics, personalChars, rules } = data;
  const personalSkipped = !policy.injectPersonalMemory
    ? '策略未注入个人记忆'
    : personalChars === 0
      ? '当前用户还没有个人记忆'
      : null;
  const indexSkipped = !policy.enabled
    ? '专家记忆已停用'
    : indexContent === null
      ? '还没有 MEMORY.md 索引'
      : null;
  const rulesSkipped = policy.injectRules ? null : '该专家运行时不渲染项目规则';
  const topicsSkipped = !policy.enabled ? '专家记忆已停用' : null;
  const blocks: AgentMemoryAssembly['blocks'] = [
    {
      kind: 'personal',
      name: PERSONAL_MEMORY_FILENAME,
      path: `${USER_CONTAINER_DIR}/${PERSONAL_MEMORY_FILENAME}`,
      chars: personalChars,
      lines: null,
      trigger: personalSkipped === null ? 'every-run' : 'skipped',
      reason: personalSkipped,
      globs: null,
    },
    {
      kind: 'index',
      name: INDEX_FILE_NAME,
      path: `${MEMORY_CONTAINER_DIR}/${INDEX_FILE_NAME}`,
      chars: utf8Bytes(indexContent),
      lines: indexContent === null ? null : countMemoryLines(indexContent),
      trigger: indexSkipped === null ? 'every-run' : 'skipped',
      reason: indexSkipped,
      globs: null,
    },
    ...rules.map((r) => ({
      kind: 'rule' as const,
      name: r.slug,
      path: `${WORKSPACE_CONTAINER_DIR}/.claude/rules/${r.slug}.md`,
      chars: utf8Bytes(r.content),
      lines: countMemoryLines(r.content),
      trigger: rulesSkipped === null ? ('every-run' as const) : ('skipped' as const),
      reason: rulesSkipped,
      globs: r.globs,
    })),
    ...topics.map((t) => ({
      kind: 'topic' as const,
      name: t.name,
      path: `${MEMORY_CONTAINER_DIR}/${t.name}`,
      chars: t.size,
      lines: null,
      trigger: topicsSkipped === null ? ('on-demand' as const) : ('skipped' as const),
      reason: topicsSkipped,
      globs: null,
    })),
  ];
  const loadedBytes = (kind: AgentMemoryAssembly['blocks'][number]['kind']) =>
    blocks
      .filter((b) => b.trigger !== 'skipped' && b.kind === kind)
      .reduce((t, b) => t + b.chars, 0);
  return {
    blocks,
    totals: {
      personalChars: loadedBytes('personal'),
      indexBytes: loadedBytes('index'),
      rulesBytes: loadedBytes('rule'),
      topicBytes: loadedBytes('topic'),
    },
    notes: ['频道与服务主体由运行期固定不注入个人记忆。'],
  };
}

async function listAgentVersionChanges(
  context: RequestContext,
  agentId: string,
  permissionId: PermissionId,
  filter: Omit<Parameters<typeof repo.memoryChanges.listFilteredPage>[1], 'agentId'>,
) {
  await authorizeObject(context, permissionId, { agentId }, AGENT_SELECTION_MISSING_MESSAGE);
  await requireAgentSlug(context.db, agentId);
  return mapCursorPage(
    await repo.memoryChanges.listFilteredPage(context.db, { agentId, ...filter }),
    repo.memoryChanges.toMemoryChange,
  );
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
  agent_memory: (context, _c, t) =>
    authorizeObject(
      context,
      'agents.memory.write',
      { agentId: t.agentId },
      AGENT_SELECTION_MISSING_MESSAGE,
    ),
  agent_rule: (context, _c, t) =>
    authorizeObject(
      context,
      'agents.rules.write',
      { agentId: t.agentId },
      AGENT_SELECTION_MISSING_MESSAGE,
    ),
};

const os = implement(memoryContract).$context<RequestContext>();
export const memoryRouter = os.router({
  readPersonal: os.readPersonal.handler(({ context }) =>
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
  personalVersions: os.personalVersions.handler(({ input, context }) =>
    listPersonalMemoryVersions(context.db, requireUser(context).businessId, {
      limit: input.query.limit,
      ...cursorOption(input.query.cursor),
    }),
  ),
  agentFileVersions: os.agentFileVersions.handler(({ input, context }) =>
    listAgentVersionChanges(context, input.params.id, 'agents.memory.read', {
      kind: 'agent_memory',
      name: input.params.name,
      includeIndexChanges: input.params.name === INDEX_FILE_NAME,
      limit: input.query.limit,
      ...cursorOption(input.query.cursor),
    }),
  ),
  agentRuleVersions: os.agentRuleVersions.handler(({ input, context }) =>
    listAgentVersionChanges(context, input.params.id, 'agents.rules.read', {
      kind: 'agent_rule',
      slug: input.params.slug,
      limit: input.query.limit,
      ...cursorOption(input.query.cursor),
    }),
  ),
  agentMemoryOverview: os.agentMemoryOverview.handler(async ({ input, context }) =>
    buildMemoryOverview(context.db, await readAgentMemoryInputs(context, input.params.id)),
  ),
  agentMemoryAssembly: os.agentMemoryAssembly.handler(async ({ input, context }) =>
    buildMemoryAssembly(await readAgentMemoryInputs(context, input.params.id)),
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
        if (!(await repo.agents.updateAgentMemoryPolicy(tx, input.params.id, input.body.policy)))
          return false;
        await repo.agentDefinitions.recordDraftVersionTx(tx, input.params.id, null);
        return true;
      }),
    );
    if (!updated) fail('NOT_FOUND', AGENT_SELECTION_MISSING_MESSAGE);
    await auditOk(context, 'agent.memory.policy.updated', input.params.id, {
      agentId: input.params.id,
      before: current,
      after: input.body.policy,
    });
    return { policy: input.body.policy };
  }),
  rollback: os.rollback.handler(async ({ input, context }) => {
    const [change] = await context.db
      .select()
      .from(schema.memoryChanges)
      .where(
        and(
          eq(schema.memoryChanges.id, input.params.id),
          eq(schema.memoryChanges.businessId, requireUser(context).businessId),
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
