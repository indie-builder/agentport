/// <reference types="bun" />
import { describe, expect, test } from 'bun:test';

import {
  accountUpdateSchema,
  agentMemberInputSchema,
  agentPermissionAllows,
  agentScopeAllows,
  businessIdSchema,
  DEFAULT_ROLES,
  grantDependencies,
  isValidBusinessId,
  type PermissionGrant,
  roleMatrixInputSchema,
  updatePersonalProfileInputSchema,
  validateGrants,
} from '../src/access.js';
import {
  AGENT_ROLES,
  agentBudgetStatusSchema,
  agentInputSchema,
  agentOptionsSchema,
  agentPackageSidecarSchema,
  agentRoleSchema,
  agentSchema,
  ddPackageServerSchema,
} from '../src/agent.js';
import { serviceEnvShape } from '../src/base.js';
import {
  apiTokenCreateInputSchema,
  apiTokenSchema,
  embedChannelCreateInputSchema,
  embedChannelUpdateInputSchema,
  externalKnowledgeCreateDocumentInputSchema,
  externalKnowledgeSearchAllInputSchema,
  imChannelCreateInputSchema,
  imChannelSchema,
  imChannelTestResultSchema,
  imChannelUpdateInputSchema,
  integrationScopeSchema,
} from '../src/channels.js';
import {
  chatContextRefSchema,
  chatRequestSchema,
  conversationSummarySchema,
  sessionSecretItemSchema,
  sessionSecretUpsertInputSchema,
} from '../src/chat.js';
import { type EntityIdKind, ID_PREFIXES, isTypeId, typeIdSchema } from '../src/id.js';
import {
  KNOWLEDGE_JOB_TIMEOUT_MS,
  knowledgeBaseSchema,
  knowledgeBaseSettingsSchema,
  knowledgeBaseStatsSchema,
  knowledgeChunkPreviewInputSchema,
  knowledgeChunkPreviewResultSchema,
  knowledgeChunkSchema,
  knowledgeChunkSeparatorsSchema,
  knowledgeChunkStrategySchema,
  knowledgeDocumentMetadataSchema,
  knowledgeDocumentSchema,
  knowledgeImageSearchResultSchema,
  knowledgeJobPayloadSchema,
  knowledgeJobSchema,
  knowledgeJobSpanSchema,
  knowledgeJobTypeSchema,
  knowledgeProcessOverridesSchema,
  knowledgeSourceBrowseInputSchema,
  knowledgeSourceBrowseResultSchema,
  knowledgeSourceInputSchema,
  knowledgeSourceResourceItemSchema,
  knowledgeSourceTypeSchema,
  knowledgeWikiLintResultSchema,
  knowledgeWikiRebuildLinksResultSchema,
  multiBaseSearchInputSchema,
} from '../src/knowledge.js';
import { notificationListQuerySchema } from '../src/memory.js';
import {
  inviteLinkCreateInputSchema,
  modelProviderDebugInputSchema,
  onboardingStatusSchema,
  platformSystemSettingsSchema,
  platformSystemSettingsUpdateSchema,
  publicInviteInfoSchema,
  registerByInviteInputSchema,
  userEnvVarUpsertInputSchema,
} from '../src/platform.js';
import {
  approvalWakeKey,
  DEFAULT_JOB_RETENTION,
  isActiveJobState,
  isRedisStreamId,
  RUN_PERSISTED_MAX_EVENTS,
  RUN_STREAM_MAXLEN,
  RUN_TRANSIENT_MAX_EVENTS,
  runCancelKey,
  runEnqueueOptions,
  runEventsConnectionName,
  runStreamKey,
  runWakeKey,
  userEventsChannel,
  webhookLiveConnectionName,
  webhookLiveStreamKey,
} from '../src/run-stream.js';
import * as Z from '../src/z.js';

const VALID_SUFFIX = '01hzy9k3m2p4q5r6s7t8v9wxyz';

describe('run-stream contracts', () => {
  test('isActiveJobState classifies active vs terminal BullMQ states', () => {
    for (const state of ['waiting', 'active', 'delayed', 'prioritized', 'waiting-children']) {
      expect(isActiveJobState(state)).toBe(true);
    }
    for (const state of ['completed', 'failed', 'unknown', '']) {
      expect(isActiveJobState(state)).toBe(false);
    }
  });

  test('isRedisStreamId validates <ms>-<seq> cursor tokens strictly', () => {
    expect(isRedisStreamId('0-0')).toBe(true);
    expect(isRedisStreamId('1734567890123-42')).toBe(true);
    for (const bad of ['', '0', '123-', '-123', '1-2-3', 'abc-0', '1-0 ', ' 1-0']) {
      expect(isRedisStreamId(bad)).toBe(false);
    }
  });

  test('stream maxlen, key builders, and enqueue options preserve contract invariants', () => {
    expect(RUN_STREAM_MAXLEN).toBe(RUN_TRANSIENT_MAX_EVENTS + RUN_PERSISTED_MAX_EVENTS);

    const keys = new Set([
      runStreamKey('run_1'),
      runEventsConnectionName('run_1'),
      runCancelKey('run_1'),
      runWakeKey('run_1'),
      approvalWakeKey('apr_1'),
      webhookLiveStreamKey('biz_1'),
      webhookLiveConnectionName('biz_1'),
      userEventsChannel('biz_1'),
    ]);
    expect(keys.size).toBe(8);
    expect(runStreamKey('run_1')).toContain('run_1');
    expect(userEventsChannel('biz_1')).toContain('biz_1');

    expect(runEnqueueOptions('job_123')).toEqual({
      jobId: 'job_123',
      attempts: 2,
      backoff: { type: 'exponential', delay: 5_000 },
      ...DEFAULT_JOB_RETENTION,
    });
  });
});

describe('TypeID prefix and format validation', () => {
  test('every entity maps to a unique lowercase prefix', () => {
    const entries = Object.entries(ID_PREFIXES) as [EntityIdKind, string][];
    const prefixes = entries.map(([, prefix]) => prefix);
    expect(entries.length).toBeGreaterThan(0);
    for (const prefix of prefixes) expect(prefix).toMatch(/^[a-z]+$/);
    expect(new Set(prefixes).size).toBe(prefixes.length);
  });

  test('isTypeId and typeIdSchema accept Crockford base32 lowercase IDs and reject malformed variants', () => {
    const agentId = `${ID_PREFIXES.agent}_${VALID_SUFFIX}`;
    const msgId = `${ID_PREFIXES.message}_${VALID_SUFFIX}`;
    const schema = typeIdSchema('agent');

    expect(isTypeId('agent', agentId)).toBe(true);
    expect(schema.safeParse(agentId).success).toBe(true);

    // Wrong entity prefix
    expect(isTypeId('agent', msgId)).toBe(false);
    expect(schema.safeParse(msgId).success).toBe(false);

    // Excluded Crockford chars (i, l, o, u), uppercase, wrong length, missing separator
    const invalidSuffixes = [
      '01hzy9k3m2p4q5r6s7t8v9wxyi',
      '01hzy9k3m2p4q5r6s7t8v9wxyl',
      '01hzy9k3m2p4q5r6s7t8v9wxyo',
      '01hzy9k3m2p4q5r6s7t8v9wxyu',
      '01HZY9K3M2P4Q5R6S7T8V9WXYZ',
      VALID_SUFFIX.slice(0, 25),
      `${VALID_SUFFIX}0`,
    ];
    for (const suffix of invalidSuffixes) {
      const candidate = `${ID_PREFIXES.agent}_${suffix}`;
      expect(isTypeId('agent', candidate)).toBe(false);
      expect(schema.safeParse(candidate).success).toBe(false);
    }
    expect(isTypeId('agent', `${ID_PREFIXES.agent}${VALID_SUFFIX}`)).toBe(false);

    const failed = schema.safeParse('bad');
    expect(failed.success).toBe(false);
    if (!failed.success) {
      expect(failed.error.issues[0]?.message).toContain(`${ID_PREFIXES.agent}_`);
    }
  });
});

describe('z.ts schema DSL and boundary helpers', () => {
  test('T and TS enforce defaults, trimming, coercion bounds, strictness, and unknown tokens', () => {
    const schema = Z.T('name:tne:10,flag:b0,enabled:b1,tags:sa0,meta:r0,page:ci:1..50=10,mode:e=fast:fast|safe');
    expect(schema.parse({ name: '  alice  ' })).toEqual({
      name: 'alice',
      flag: false,
      enabled: true,
      tags: [],
      meta: {},
      page: 10,
      mode: 'fast',
    });

    expect(schema.parse({ name: 'ok', page: '25', extraField: 'ignored' })).toMatchObject({ page: 25 });
    expect(schema.safeParse({ name: '   ' }).success).toBe(false);
    expect(schema.safeParse({ name: 'a'.repeat(11) }).success).toBe(false);
    expect(schema.safeParse({ name: 'ok', page: 0 }).success).toBe(false);
    expect(schema.safeParse({ name: 'ok', page: 51 }).success).toBe(false);

    const strictSchema = Z.TS('kind:l:ping,code:ln:200,ok:lb:true');
    expect(strictSchema.safeParse({ kind: 'ping', code: 200, ok: true }).success).toBe(true);
    expect(strictSchema.safeParse({ kind: 'ping', code: 200, ok: true, extra: 1 }).success).toBe(false);

    expect(() => Z.T('bad:unknownToken')).toThrow();
  });

  test('patchOf makes fields optional and unwraps defaults so omitted keys stay undefined', () => {
    const createSchema = Z.T('title:tne,limit:ci:1..100=20,active:b1');
    const patchSchema = Z.patchOf(createSchema);
    expect(patchSchema.parse({})).toEqual({});
    expect(patchSchema.parse({ title: '  updated  ' })).toEqual({ title: 'updated' });
    expect(patchSchema.safeParse({ limit: 0 }).success).toBe(false);
  });

  test('cursorQuerySchema, parseUrl, hasEmbeddedCredentials, utf8Bytes, and ERROR_META enforce boundaries', () => {
    const querySchema = Z.cursorQuerySchema({ max: 25, default: 10 });
    expect(querySchema.parse({})).toEqual({ limit: 10 });
    expect(querySchema.parse({ limit: '25', cursor: 'abc' })).toEqual({ limit: 25, cursor: 'abc' });
    expect(querySchema.safeParse({ limit: 26 }).success).toBe(false);
    expect(querySchema.safeParse({ limit: 0 }).success).toBe(false);
    expect(querySchema.safeParse({ cursor: '' }).success).toBe(false);

    const credUrl = Z.parseUrl('https://user:pass@example.com/hook');
    const userOnlyUrl = Z.parseUrl('https://token@example.com/hook');
    const cleanUrl = Z.parseUrl('https://example.com/hook');
    expect(credUrl).not.toBeNull();
    expect(userOnlyUrl).not.toBeNull();
    expect(cleanUrl).not.toBeNull();
    if (credUrl && userOnlyUrl && cleanUrl) {
      expect(Z.hasEmbeddedCredentials(credUrl)).toBe(true);
      expect(Z.hasEmbeddedCredentials(userOnlyUrl)).toBe(true);
      expect(Z.hasEmbeddedCredentials(cleanUrl)).toBe(false);
    }
    expect(Z.parseUrl('not a url')).toBeNull();

    expect(Z.utf8Bytes('abc')).toBe(3);
    expect(Z.utf8Bytes('é')).toBe(2);
    expect(Z.utf8Bytes('中文')).toBe(6);
    expect(Z.utf8Bytes('🚀')).toBe(4);

    for (const code of Z.errorCodeSchema.options) {
      const meta = Z.ERROR_META[code];
      expect(meta.status).toBeGreaterThanOrEqual(400);
      expect(meta.status).toBeLessThan(600);
      expect(typeof meta.retryable).toBe('boolean');
      expect(meta.hint.length).toBeGreaterThan(0);
    }
  });
});

describe('access contracts & scope invariants', () => {
  test('businessIdSchema enforces 1..160 Unicode code points without whitespace or control chars', () => {
    expect(isValidBusinessId('u_01')).toBe(true);
    expect(isValidBusinessId('🚀'.repeat(160))).toBe(true);
    expect(isValidBusinessId('🚀'.repeat(161))).toBe(false);
    expect(isValidBusinessId('')).toBe(false);
    expect(isValidBusinessId('user 1')).toBe(false);
    expect(isValidBusinessId('user\u00A01')).toBe(false);
    expect(isValidBusinessId('user\x001')).toBe(false);
    expect(businessIdSchema.safeParse('valid-id').success).toBe(true);
    expect(businessIdSchema.safeParse('bad id').success).toBe(false);
  });

  test('agentScopeAllows and agentPermissionAllows handle existence, default agents, inactive agents, and scopes', () => {
    const missing = { exists: false, isDefault: true, ownerBusinessId: 'u1', canUse: true, canMaintain: true };
    expect(agentScopeAllows('platform', missing, 'u1')).toBe(false);
    expect(
      agentPermissionAllows([{ permissionId: 'agents.read', scope: 'platform' }], 'agents.read', missing, 'u1'),
    ).toBe(false);

    const defaultAgent = {
      exists: true,
      isDefault: true,
      ownerBusinessId: 'other',
      canUse: false,
      canMaintain: false,
    };
    expect(agentPermissionAllows([], 'agents.read', defaultAgent, 'u1')).toBe(true);
    expect(agentPermissionAllows([], 'agents.use', defaultAgent, 'u1')).toBe(true);
    expect(agentPermissionAllows([], 'agents.config.read', defaultAgent, 'u1')).toBe(false);

    const inactiveOwned = {
      exists: true,
      isDefault: false,
      ownerBusinessId: 'u1',
      canUse: true,
      canMaintain: true,
      organizationVisible: true,
      inactive: true,
    };
    expect(agentScopeAllows('authorized_agents', inactiveOwned, 'u1')).toBe(false);
    expect(agentScopeAllows('maintained_agents', inactiveOwned, 'u1')).toBe(true);
    expect(
      agentPermissionAllows([{ permissionId: 'agents.use', scope: 'platform' }], 'agents.use', inactiveOwned, 'u1'),
    ).toBe(false);
    expect(
      agentPermissionAllows(
        [{ permissionId: 'agents.read', scope: 'maintained_agents' }],
        'agents.read',
        inactiveOwned,
        'u1',
      ),
    ).toBe(true);

    const orgVisible = {
      exists: true,
      isDefault: false,
      ownerBusinessId: null,
      canUse: false,
      canMaintain: false,
      organizationVisible: true,
    };
    expect(agentScopeAllows('authorized_agents', orgVisible, 'u1')).toBe(true);
    expect(agentScopeAllows('owned_agents', orgVisible, 'u1')).toBe(false);
  });

  test('validateGrants enforces scope support, uniqueness, read dependencies, and scope coverage', () => {
    for (const role of DEFAULT_ROLES) {
      expect(validateGrants(role.grants)).toBeNull();
    }

    // Unsupported scope
    expect(validateGrants([{ permissionId: 'governance.read', scope: 'own_data' }])).not.toBeNull();

    // Duplicate (permissionId, scope)
    expect(
      validateGrants([
        { permissionId: 'overview.read', scope: 'own_data' },
        { permissionId: 'overview.read', scope: 'own_data' },
      ]),
    ).not.toBeNull();

    // Missing read dependency
    expect(validateGrants([{ permissionId: 'agents.config.update', scope: 'owned_agents' }])).not.toBeNull();
    expect(grantDependencies('agents.export').length).toBeGreaterThan(1);
    expect(
      validateGrants([
        { permissionId: 'agents.export', scope: 'owned_agents' },
        { permissionId: 'agents.config.read', scope: 'owned_agents' },
      ]),
    ).not.toBeNull();

    // Insufficient dependency scope coverage vs sufficient broader scope
    const narrowerDep: PermissionGrant[] = [
      { permissionId: 'agents.config.read', scope: 'owned_agents' },
      { permissionId: 'agents.config.update', scope: 'maintained_agents' },
    ];
    expect(validateGrants(narrowerDep)).not.toBeNull();

    const broaderDep: PermissionGrant[] = [
      { permissionId: 'agents.config.read', scope: 'maintained_agents' },
      { permissionId: 'agents.config.update', scope: 'owned_agents' },
    ];
    expect(validateGrants(broaderDep)).toBeNull();
  });

  test('roleMatrixInputSchema and member/account update schemas enforce cross-field invariants', () => {
    const baseRole = {
      id: 'role_1',
      name: 'Auditor',
      grants: [{ permissionId: 'audit.read' as const, scope: 'platform' as const }],
    };
    expect(roleMatrixInputSchema.safeParse({ expectedRevision: 1, roles: [baseRole] }).success).toBe(true);
    expect(
      roleMatrixInputSchema.safeParse({
        expectedRevision: 1,
        roles: [baseRole, { ...baseRole, name: 'Auditor 2' }],
      }).success,
    ).toBe(false);
    expect(
      roleMatrixInputSchema.safeParse({
        expectedRevision: 1,
        roles: [baseRole, { ...baseRole, id: 'role_2' }],
      }).success,
    ).toBe(false);

    expect(accountUpdateSchema.safeParse({}).success).toBe(false);
    expect(accountUpdateSchema.safeParse({ name: 'Alice' }).success).toBe(true);
    expect(agentMemberInputSchema.safeParse({ canUse: false, canMaintain: false }).success).toBe(false);
    expect(agentMemberInputSchema.safeParse({ canUse: true, canMaintain: false }).success).toBe(true);
    expect(updatePersonalProfileInputSchema.safeParse({ name: '   ' }).success).toBe(false);
  });

  test('WREN_RUNTIME_URL accepts empty/omitted/URL and notificationListQuerySchema parses stringbool', () => {
    expect(serviceEnvShape.WREN_RUNTIME_URL.parse(undefined)).toBe('');
    expect(serviceEnvShape.WREN_RUNTIME_URL.parse('')).toBe('');
    expect(serviceEnvShape.WREN_RUNTIME_URL.parse('http://localhost:8000')).toBe('http://localhost:8000');
    expect(serviceEnvShape.WREN_RUNTIME_URL.safeParse('not-a-url').success).toBe(false);

    expect(notificationListQuerySchema.parse({}).unreadOnly).toBe(false);
    expect(notificationListQuerySchema.parse({ unreadOnly: 'true' }).unreadOnly).toBe(true);
    expect(notificationListQuerySchema.parse({ unreadOnly: 'false' }).unreadOnly).toBe(false);
    expect(notificationListQuerySchema.safeParse({ unreadOnly: 'invalid' }).success).toBe(false);
  });

  test('Wave 2 single-track contracts: agent role, chat attachmentIds, agent options, and ddPackageServerSchema', () => {
    expect(agentRoleSchema.parse(undefined)).toBe(AGENT_ROLES[0]);
    expect(agentRoleSchema.safeParse('').success).toBe(false);
    expect(agentRoleSchema.safeParse('自定义角色').success).toBe(false);
    expect(agentInputSchema.safeParse({ slug: 'demo', name: 'Demo', role: '' }).success).toBe(false);
    expect(agentInputSchema.parse({ slug: 'demo', name: 'Demo' }).role).toBe('通用助手');
    expect(
      agentSchema.safeParse({
        id: 'agt_1',
        slug: 'demo',
        name: 'Demo',
        role: '非法角色',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        createdBy: 'biz_1',
        ownerBusinessId: 'biz_1',
        parentId: null,
        isDefault: false,
      }).success,
    ).toBe(false);

    const uuid = '0195f0c1-1234-7000-8000-000000000001';
    expect(chatRequestSchema.safeParse({ message: null, attachmentIds: [uuid] }).success).toBe(true);
    expect(
      chatRequestSchema.safeParse({
        message: 'hi',
        attachments: [{ filename: 'a.txt', dataBase64: 'aGk=' }],
      }).success,
    ).toBe(false);

    const opts = agentOptionsSchema.parse({
      servers: [
        { id: 'srv_1', name: 'crm', kind: 'http' },
        { id: 'srv_2', name: 'sales', kind: 'data_domain', dataDomainId: 'dd_1' },
      ],
      skills: [],
      plugins: [],
      runtimeEnvironments: [],
    });
    expect(opts.servers[1]?.dataDomainId).toBe('dd_1');

    const ddSrv = ddPackageServerSchema.parse({
      name: 'sales-data',
      kind: 'data_domain',
      dataDomainSlug: 'sales',
    });
    expect(ddSrv.dataDomainSlug).toBe('sales');
    const sidecar = agentPackageSidecarSchema.parse({
      version: 1,
      agent: { slug: 'demo', name: 'Demo' },
      servers: [ddSrv],
    });
    expect(sidecar.servers[0]?.kind).toBe('data_domain');
  });

  test('Wave 3 single-track contracts: agent budget unified onto budget_limits', () => {
    expect('monthlyBudgetUsd' in agentInputSchema.shape).toBe(false);
    expect('budgetAlertRatio' in agentInputSchema.shape).toBe(false);
    expect(
      agentPackageSidecarSchema.safeParse({
        version: 1,
        agent: { slug: 'demo', name: 'Demo', monthlyBudgetUsd: 10 },
      }).success,
    ).toBe(false);
    expect(
      agentPackageSidecarSchema.safeParse({
        version: 1,
        agent: { slug: 'demo', name: 'Demo', budgetAlertRatio: 0.8 },
      }).success,
    ).toBe(false);

    expect(
      agentBudgetStatusSchema.parse({
        budgetLimitId: null,
        limitUsd: null,
        alertRatio: null,
        periodStart: '2026-01-01T00:00:00.000Z',
        spentUsd: 0,
        ratio: null,
        state: 'unlimited',
      }),
    ).toMatchObject({ state: 'unlimited', budgetLimitId: null, limitUsd: null, alertRatio: null });
    expect(
      agentBudgetStatusSchema.parse({
        budgetLimitId: `bl_${VALID_SUFFIX}`,
        limitUsd: 50,
        alertRatio: 0.8,
        periodStart: '2026-01-01T00:00:00.000Z',
        spentUsd: 42,
        ratio: 0.84,
        state: 'alert',
      }),
    ).toMatchObject({ state: 'alert', limitUsd: 50, alertRatio: 0.8 });
  });

  test('WeKnora foundation contracts: KB settings, wecom_drive, job kinds, scopes, chat contextRefs, embed channels, and user env vars', () => {
    expect(ID_PREFIXES.embedChannel).toBe('emb');
    expect(ID_PREFIXES.userEnvVar).toBe('uev');
    expect(isTypeId('embedChannel', `emb_${VALID_SUFFIX}`)).toBe(true);
    expect(isTypeId('userEnvVar', `uev_${VALID_SUFFIX}`)).toBe(true);

    // Knowledge base settings with retrievalDefaults, profile, autoQuestions, models
    const settings = knowledgeBaseSettingsSchema.parse({
      wikiAutoUpdate: false,
      chunkTokens: 800,
      chunkOverlap: 120,
      autoQuestions: true,
      questionCount: 3,
      summaryModel: 'claude-sonnet-4-5',
      visionModel: 'claude-sonnet-4-5',
      retrievalDefaults: {
        kinds: ['document', 'faq'],
        rerank: true,
        topK: 12,
        rrfK: 60,
        minVectorScore: 0.35,
        onlyRecommended: false,
        faqPriority: true,
        faqDirectAnswerThreshold: 0.9,
        imageVectorMinScore: 0.3,
      },
      profile: {
        gist: '产品文档库',
        topics: ['API', '部署'],
        sampleQuestions: ['如何部署？'],
        updatedAt: '2026-12-19T00:00:00.000Z',
        origin: 'auto',
      },
    });
    expect(settings.questionCount).toBe(3);
    expect(settings.retrievalDefaults?.rrfK).toBe(60);
    expect(settings.profile?.origin).toBe('auto');
    expect(
      knowledgeBaseSettingsSchema.safeParse({
        wikiAutoUpdate: false,
        chunkTokens: 800,
        chunkOverlap: 120,
        questionCount: 6,
      }).success,
    ).toBe(false);

    // Source type wecom_drive & job kinds question_generate / profile_generate
    expect(knowledgeSourceTypeSchema.options).toContain('wecom_drive');
    expect(
      knowledgeSourceInputSchema.safeParse({
        name: '企微微盘',
        type: 'wecom_drive',
        config: { corpId: 'ww123' },
        secrets: { corpSecret: 'sec123' },
        ranges: [{ kind: 'wecom_drive_space', externalId: 'space_1' }],
      }).success,
    ).toBe(true);
    expect(knowledgeJobTypeSchema.options).toContain('question_generate');
    expect(knowledgeJobTypeSchema.options).toContain('profile_generate');
    expect(KNOWLEDGE_JOB_TIMEOUT_MS.question_generate).toBeGreaterThan(0);
    expect(KNOWLEDGE_JOB_TIMEOUT_MS.profile_generate).toBeGreaterThan(0);
    expect(
      knowledgeJobPayloadSchema.safeParse({
        type: 'question_generate',
        baseId: `kb_${VALID_SUFFIX}`,
        documentId: `kdoc_${VALID_SUFFIX}`,
      }).success,
    ).toBe(true);
    expect(
      knowledgeJobPayloadSchema.safeParse({ type: 'profile_generate', baseId: `kb_${VALID_SUFFIX}` }).success,
    ).toBe(true);
    expect(
      knowledgeJobSchema.parse({
        id: `kjob_${VALID_SUFFIX}`,
        type: 'profile_generate',
        step: null,
        progress: 0,
        attempts: 0,
        error: null,
        documentId: null,
        sourceId: null,
        documentTitle: null,
        sourceName: null,
        createdAt: '2026-12-19T00:00:00.000Z',
        startedAt: null,
        endedAt: null,
        status: 'queued',
      }),
    ).toMatchObject({ baseId: null, baseName: null });

    // Chunk generatedQuestions default
    expect(
      knowledgeChunkSchema.parse({
        id: `kchk_${VALID_SUFFIX}`,
        documentId: `kdoc_${VALID_SUFFIX}`,
        versionId: `kdv_${VALID_SUFFIX}`,
        ordinal: 0,
        heading: null,
        content: 'hello',
        enabled: true,
        editedByUser: false,
        pageFrom: null,
        pageTo: null,
        kind: 'text',
      }).generatedQuestions,
    ).toEqual([]);

    // API token knowledge scopes & allowedKnowledgeBaseIds
    expect(integrationScopeSchema.options).toContain('knowledge.read');
    expect(integrationScopeSchema.options).toContain('knowledge.write');
    expect(
      apiTokenCreateInputSchema.safeParse({
        name: 'KB Reader',
        scopes: ['knowledge.read', 'knowledge.write'],
        allowedKnowledgeBaseIds: [`kb_${VALID_SUFFIX}`],
      }).success,
    ).toBe(true);
    expect(
      apiTokenSchema.parse({
        id: `atk_${VALID_SUFFIX}`,
        name: 'KB Reader',
        tokenPrefix: 'atk_1234',
        createdAt: '2026-12-19T00:00:00.000Z',
        expiresAt: null,
        revokedAt: null,
        lastUsedAt: null,
        previousTokenExpiresAt: null,
        scopes: ['knowledge.read'],
        allowedAgentIds: null,
        maxConcurrentRuns: null,
      }).allowedKnowledgeBaseIds,
    ).toBeNull();

    // Chat contextRefs
    expect(
      chatContextRefSchema.safeParse({ kind: 'knowledge_base', id: `kb_${VALID_SUFFIX}`, label: 'Docs' }).success,
    ).toBe(true);
    expect(
      chatRequestSchema.safeParse({
        message: 'hello',
        contextRefs: Array.from({ length: 11 }, (_, idx) => ({ kind: 'skill', id: `skl_${idx}` })),
      }).success,
    ).toBe(false);

    // Embed channels
    const emb = embedChannelCreateInputSchema.parse({ agentId: `agt_${VALID_SUFFIX}`, name: 'Website Widget' });
    expect(emb).toMatchObject({ enabled: true, theme: 'system', rateLimitPerMinute: 20, rateLimitPerDay: 500 });
    expect(embedChannelUpdateInputSchema.safeParse({}).success).toBe(false);
    expect(embedChannelUpdateInputSchema.safeParse({ enabled: false }).success).toBe(true);

    // User env vars, onboarding, model debug, multi-base search, external KB
    expect(userEnvVarUpsertInputSchema.safeParse({ key: 'OPENAI_API_KEY', value: 'sk-test' }).success).toBe(true);
    expect(userEnvVarUpsertInputSchema.safeParse({ key: 'lowercase_bad', value: 'v' }).success).toBe(false);
    expect(
      onboardingStatusSchema.safeParse({
        hasModelProvider: true,
        hasKnowledgeProfile: true,
        hasKnowledgeBase: true,
        hasIndexedDocument: false,
        hasPublishedAgent: true,
        hasConversation: false,
      }).success,
    ).toBe(true);
    expect(modelProviderDebugInputSchema.safeParse({ prompt: 'ping', maxTokens: 128 }).success).toBe(true);
    expect(multiBaseSearchInputSchema.parse({ query: 'deploy' }).topK).toBe(10);
    expect(externalKnowledgeSearchAllInputSchema.parse({ query: 'deploy' }).kinds).toBeUndefined();
    expect(externalKnowledgeCreateDocumentInputSchema.safeParse({ title: 'Guide', content: '# Hi' }).success).toBe(
      true,
    );
  });

  test('WeKnora Round 2 foundation contracts: IM channels, KB deepening, chat controls, system settings, and invite links', () => {
    // 1. TypeID prefixes & IM channels
    expect(ID_PREFIXES.imChannel).toBe('imc');
    expect(ID_PREFIXES.imChannelBinding).toBe('imb');
    expect(ID_PREFIXES.inviteLink).toBe('inv');
    expect(isTypeId('imChannel', `imc_${VALID_SUFFIX}`)).toBe(true);
    expect(isTypeId('imChannelBinding', `imb_${VALID_SUFFIX}`)).toBe(true);
    expect(isTypeId('inviteLink', `inv_${VALID_SUFFIX}`)).toBe(true);

    const imcCreate = imChannelCreateInputSchema.parse({
      agentId: `agt_${VALID_SUFFIX}`,
      platform: 'feishu',
      name: '飞书客服机器人',
      config: { appId: 'cli_123', baseUrl: 'https://open.feishu.cn' },
      secrets: { appSecret: 'sec_xyz', encryptKey: 'enc_key_1', verificationToken: 'ver_tok_1' },
    });
    expect(imcCreate).toMatchObject({ enabled: true, sessionMode: 'user', welcomeMessage: null });
    expect(
      imChannelCreateInputSchema.safeParse({
        agentId: `agt_${VALID_SUFFIX}`,
        platform: 'feishu',
        name: 'Bad Config',
        config: { encryptKey: 'should_not_be_in_config' },
      }).success,
    ).toBe(false);
    expect(imChannelUpdateInputSchema.safeParse({}).success).toBe(false);
    expect(imChannelUpdateInputSchema.safeParse({ sessionMode: 'thread' }).success).toBe(true);
    expect(
      imChannelSchema.parse({
        id: `imc_${VALID_SUFFIX}`,
        agentId: `agt_${VALID_SUFFIX}`,
        platform: 'slack',
        name: 'Slack Bot',
        enabled: true,
        sessionMode: 'channel',
        config: { botUserId: 'U123' },
        hasSecrets: true,
        callbackPath: `/api/integrations/im-channels/imc_${VALID_SUFFIX}/callback`,
        welcomeMessage: null,
        createdBy: 'biz_1',
        createdAt: '2026-12-19T00:00:00.000Z',
        updatedAt: '2026-12-19T00:00:00.000Z',
      }).agentName,
    ).toBeNull();
    expect(imChannelTestResultSchema.parse({ ok: true, message: 'OK', latencyMs: 42 }).ok).toBe(true);

    // 2. Knowledge deepening: spans, customMetadata, process overrides, wiki lint/rebuild, image search
    const span = knowledgeJobSpanSchema.parse({
      stage: 'parse',
      status: 'completed',
      startedAt: '2026-12-19T00:00:00.000Z',
      finishedAt: '2026-12-19T00:00:01.000Z',
      durationMs: 1000,
    });
    expect(span.stage).toBe('parse');
    expect(
      knowledgeJobSchema.parse({
        id: `kjob_${VALID_SUFFIX}`,
        type: 'ingest',
        step: null,
        progress: 100,
        attempts: 1,
        error: null,
        documentId: `kdoc_${VALID_SUFFIX}`,
        sourceId: null,
        documentTitle: 'Doc',
        sourceName: null,
        createdAt: '2026-12-19T00:00:00.000Z',
        startedAt: null,
        endedAt: null,
        status: 'succeeded',
      }).spans,
    ).toEqual([]);
    expect(knowledgeDocumentMetadataSchema.safeParse({ dept: 'finance', env: 'prod' }).success).toBe(true);
    expect(
      knowledgeDocumentMetadataSchema.safeParse(
        Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, 'v'])),
      ).success,
    ).toBe(false);
    expect(
      knowledgeDocumentSchema.parse({
        id: `kdoc_${VALID_SUFFIX}`,
        createdAt: '2026-12-19T00:00:00.000Z',
        updatedAt: '2026-12-19T00:00:00.000Z',
        baseId: `kb_${VALID_SUFFIX}`,
        folderId: null,
        title: 'Doc',
        sourceUrl: null,
        sourcePath: null,
        mimeType: 'text/markdown',
        sizeBytes: 12,
        currentVersionId: null,
        tags: [],
        lastSyncedAt: null,
        status: 'ready',
        sourceType: 'manual',
      }).customMetadata,
    ).toEqual({});
    expect(knowledgeProcessOverridesSchema.parse({ chunkTokens: 600, forceDocling: true }).forceDocling).toBe(true);
    expect(
      knowledgeWikiLintResultSchema.safeParse({
        issues: [
          {
            kind: 'broken_link',
            severity: 'error',
            pageId: `kwp_${VALID_SUFFIX}`,
            pageSlug: 'intro',
            pageTitle: 'Intro',
            message: 'Missing target',
            targetSlug: 'missing',
          },
        ],
        stats: { totalPages: 3, brokenLinks: 1, orphanPages: 0, stalePages: 0, emptyStubs: 0, duplicateTitles: 0 },
      }).success,
    ).toBe(true);
    expect(
      knowledgeWikiRebuildLinksResultSchema.parse({ updatedPages: 2, totalLinks: 5, brokenLinks: 1 }).totalLinks,
    ).toBe(5);
    expect(
      knowledgeImageSearchResultSchema.parse({
        hits: [
          {
            documentId: `kdoc_${VALID_SUFFIX}`,
            documentTitle: 'Diagram',
            chunkId: `kchk_${VALID_SUFFIX}`,
            assetKey: 'img1.png',
            score: 0.92,
            caption: 'Architecture',
            ocrText: null,
          },
        ],
        latencyMs: 55,
      }).warnings,
    ).toEqual([]);

    // 3. Chat overrides, pinnedAt, session secrets
    expect(
      chatRequestSchema.parse({ message: 'hi', modelOverride: 'claude-opus-4-5', effortOverride: 'high' }),
    ).toMatchObject({ modelOverride: 'claude-opus-4-5', effortOverride: 'high' });
    expect(chatRequestSchema.safeParse({ message: 'hi', effortOverride: 'xhigh' }).success).toBe(false);
    expect(
      conversationSummarySchema.parse({
        id: `conv_${VALID_SUFFIX}`,
        agentId: `agt_${VALID_SUFFIX}`,
        agentName: 'Bot',
        title: 'Chat',
        createdAt: '2026-12-19T00:00:00.000Z',
        updatedAt: '2026-12-19T00:00:00.000Z',
        pinnedAt: '2026-12-19T01:00:00.000Z',
      }).pinnedAt,
    ).toBe('2026-12-19T01:00:00.000Z');
    expect(
      sessionSecretItemSchema.parse({ key: 'API_KEY', maskedValue: 'sk-***', updatedAt: '2026-12-19T00:00:00.000Z' })
        .key,
    ).toBe('API_KEY');
    expect(sessionSecretUpsertInputSchema.safeParse({ key: 'MY_TOKEN', value: 'secret' }).success).toBe(true);
    expect(sessionSecretUpsertInputSchema.safeParse({ key: 'bad_key', value: 'secret' }).success).toBe(false);

    // 4. Platform system settings & invite links
    expect(
      platformSystemSettingsSchema.parse({
        defaultChatModel: 'claude-sonnet-4-5',
        defaultSummaryModel: null,
        defaultVisionModel: null,
        inviteRegisterEnabled: true,
        defaultRetrievalSettings: { topK: 8, rerank: true },
        updatedAt: null,
        updatedBy: null,
      }).inviteRegisterEnabled,
    ).toBe(true);
    expect(platformSystemSettingsUpdateSchema.safeParse({}).success).toBe(false);
    expect(
      platformSystemSettingsUpdateSchema.safeParse({ inviteRegisterEnabled: true, defaultChatModel: null }).success,
    ).toBe(true);
    expect(inviteLinkCreateInputSchema.parse({ roleId: `role_${VALID_SUFFIX}` })).toMatchObject({
      label: null,
      departmentId: null,
      maxUses: null,
      expiresAt: null,
    });
    expect(
      publicInviteInfoSchema.parse({
        valid: true,
        label: '团队邀请',
        roleName: '用户',
        remainingUses: 5,
        expiresAt: null,
      }).valid,
    ).toBe(true);
    expect(
      registerByInviteInputSchema.safeParse({
        code: 'INV123456',
        username: 'alice',
        password: 'password123',
        name: 'Alice',
      }).success,
    ).toBe(true);
  });

  test('Round 3 Wave 7 KB foundation schemas: stats, chunking strategy, parentContent, and source browsing', () => {
    // 1. KB list stats & document chunkCount defaults
    expect(knowledgeBaseStatsSchema.parse({})).toEqual({
      documentCount: 0,
      faqCount: 0,
      wikiPageCount: 0,
      activeJobCount: 0,
    });
    const kb = knowledgeBaseSchema.parse({
      id: `kb_${VALID_SUFFIX}`,
      name: '产品手册',
      slug: 'product-docs',
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:00.000Z',
      serverId: `srv_${VALID_SUFFIX}`,
      embeddingProfileId: `kmp_${VALID_SUFFIX}`,
      rerankProfileId: null,
      asrProfileId: null,
      status: 'active',
      settings: { wikiAutoUpdate: false, chunkTokens: 800, chunkOverlap: 120 },
    });
    expect(kb).toMatchObject({ documentCount: 0, faqCount: 0, wikiPageCount: 0, activeJobCount: 0 });

    const doc = knowledgeDocumentSchema.parse({
      id: `kdoc_${VALID_SUFFIX}`,
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:00.000Z',
      baseId: `kb_${VALID_SUFFIX}`,
      folderId: null,
      title: '指南.md',
      sourceUrl: null,
      sourcePath: null,
      mimeType: 'text/markdown',
      sizeBytes: 1024,
      currentVersionId: `kdv_${VALID_SUFFIX}`,
      tags: ['ops'],
      lastSyncedAt: null,
      status: 'ready',
      sourceType: 'upload',
    });
    expect(doc.chunkCount).toBe(0);
    expect(doc.sizeBytes).toBe(1024);

    // 2. Chunking strategy, separators, parent-child settings & preview schemas
    expect(knowledgeChunkStrategySchema.options).toEqual(['auto', 'heading', 'heuristic', 'recursive']);
    expect(knowledgeChunkSeparatorsSchema.parse(['\n\n', '\n', '。', '. ', ' '])).toHaveLength(5);
    expect(knowledgeChunkSeparatorsSchema.safeParse([]).success).toBe(false);
    expect(knowledgeChunkSeparatorsSchema.safeParse(['']).success).toBe(false);
    expect(knowledgeChunkSeparatorsSchema.safeParse(Array.from({ length: 9 }, () => '\n')).success).toBe(false);

    const settings = knowledgeBaseSettingsSchema.parse({
      wikiAutoUpdate: true,
      chunkTokens: 600,
      chunkOverlap: 80,
      chunkStrategy: 'recursive',
      chunkSeparators: ['\n\n', '。'],
      parentChildEnabled: false,
      parentChunkTokens: 2048,
    });
    expect(settings).toMatchObject({
      chunkStrategy: 'recursive',
      chunkSeparators: ['\n\n', '。'],
      parentChildEnabled: false,
      parentChunkTokens: 2048,
    });
    expect(
      knowledgeProcessOverridesSchema.parse({
        chunkStrategy: 'heading',
        parentChildEnabled: true,
        parentChunkTokens: 1024,
      }),
    ).toMatchObject({ chunkStrategy: 'heading', parentChildEnabled: true, parentChunkTokens: 1024 });
    expect(knowledgeProcessOverridesSchema.safeParse({ parentChunkTokens: 256 }).success).toBe(false);

    expect(
      knowledgeChunkPreviewInputSchema.parse({
        sample: '# A\nhello',
        chunkTokens: 500,
        chunkOverlap: 50,
        chunkStrategy: 'heading',
        chunkSeparators: ['\n\n'],
        parentChildEnabled: true,
        parentChunkTokens: 1500,
      }),
    ).toMatchObject({ chunkStrategy: 'heading', parentChildEnabled: true, parentChunkTokens: 1500 });

    const prevOut = knowledgeChunkPreviewResultSchema.parse({
      chunks: [{ index: 0, length: 10, heading: 'A', content: 'hello', estimatedTokens: 2, parentOrdinal: null }],
      stats: { count: 1, avgChars: 10, minChars: 10, maxChars: 10 },
      truncated: false,
      strategyUsed: 'heading',
      totalChunks: 1,
      parentCount: 0,
      avgTokens: 2,
      minTokens: 2,
      maxTokens: 2,
    });
    expect(prevOut.strategyUsed).toBe('heading');
    expect(prevOut.chunks[0]?.estimatedTokens).toBe(2);

    // 3. Chunk parentContent
    const chunk = knowledgeChunkSchema.parse({
      id: `kchk_${VALID_SUFFIX}`,
      documentId: `kdoc_${VALID_SUFFIX}`,
      versionId: `kdv_${VALID_SUFFIX}`,
      ordinal: 1,
      parentOrdinal: 0,
      parentContent: 'Parent section text',
      heading: 'A',
      content: 'Child text',
      enabled: true,
      editedByUser: false,
      pageFrom: 1,
      pageTo: 1,
      kind: 'text',
    });
    expect(chunk.parentContent).toBe('Parent section text');

    // 4. Remote source resource browsing schemas
    const item = knowledgeSourceResourceItemSchema.parse({
      externalId: 'space_1',
      kind: 'wiki_space',
      name: '研发文档',
      hasChildren: true,
      parentId: null,
      url: 'https://example.com/wiki/space_1',
    });
    expect(item.hasChildren).toBe(true);
    expect(
      knowledgeSourceBrowseInputSchema.parse({
        type: 'feishu_wiki',
        connectionId: `ksrc_${VALID_SUFFIX}`,
        parentId: 'node_1',
        cursor: 'cur_2',
      }),
    ).toMatchObject({ type: 'feishu_wiki', parentId: 'node_1' });
    expect(knowledgeSourceBrowseInputSchema.safeParse({ type: 'notion', connectionId: 'bad_id' }).success).toBe(false);
    expect(
      knowledgeSourceBrowseResultSchema.parse({
        supported: true,
        items: [item],
        nextCursor: null,
        message: null,
      }).items,
    ).toHaveLength(1);
  });
});
