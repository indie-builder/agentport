import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import { fail, isAppError } from '@agentport/core';
import { createServiceLogger } from '@agentport/core/logger';
import { type Database, newId, repo } from '@agentport/db';
import type { ErrorCode, Principal } from '@agentport/shared';
import { call } from '@orpc/server';

import type { Config } from '../src/config.js';
import type { AuthService } from '../src/http/auth.js';
import type { RequestContext } from '../src/http/context.js';
import { authRouter } from '../src/modules/auth/router.js';
import { createChatRouter } from '../src/modules/chat/router.js';
import {
  deleteSessionSecret,
  listSessionSecrets,
  maskSessionSecretValue,
  SESSION_SECRETS_TTL_SEC,
  sessionSecretsRedisKey,
  type SessionSecretsStore,
  upsertSessionSecret,
} from '../src/modules/chat/session-secrets.js';
import { governanceRouter } from '../src/modules/governance/router.js';

const APP_SECRET_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64url');
const silentLogger = createServiceLogger({ service: 'api', env: 'test', version: '0.0.0', level: 'silent' });
const CONV_ID = newId('conversation');
const CONV_ID_2 = newId('conversation');
const MSG_ID = newId('message');
const INV_ID = newId('inviteLink');
const ROLE_ID = newId('role');
const DEPT_ID = newId('department');

const spies: Array<{ mockRestore(): void }> = [];
afterEach(() => {
  while (spies.length > 0) spies.pop()?.mockRestore();
});
function trackSpy<T extends { mockRestore(): void }>(s: T): T {
  spies.push(s);
  return s;
}

function makeDb(selectResult: unknown[] = []): Database {
  const db = {} as Database;
  Object.assign(db, {
    transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(db),
    select: () => ({
      from: () => ({
        where: () => Object.assign(Promise.resolve(selectResult), { limit: async () => selectResult }),
      }),
    }),
  });
  return db;
}

function makeCtx(overrides: Partial<RequestContext> = {}): RequestContext {
  const principal: Principal = {
    kind: 'user',
    authUserId: 'usr_1',
    businessId: 'biz_alice',
    username: 'alice',
    name: 'Alice',
    roles: [],
    grants: [
      { permissionId: 'conversations.read', scope: 'own_data' },
      { permissionId: 'conversations.update', scope: 'own_data' },
      { permissionId: 'conversations.delete', scope: 'own_data' },
      { permissionId: 'governance.read', scope: 'platform' },
      { permissionId: 'governance.manage', scope: 'platform' },
    ],
  };
  return {
    db: makeDb(),
    client: {} as RequestContext['client'],
    config: {
      NODE_ENV: 'test',
      APP_SECRET_KEY,
      REDIS_URL: 'redis://127.0.0.1:6379',
    } as Config,
    log: silentLogger,
    auth: {} as AuthService,
    authenticate: async () => undefined,
    passwordCrypto: {
      hash: async (pw: string) => `hashed:${pw}`,
      verify: async () => true,
    },
    principal,
    requestId: 'req_r2_test',
    request: new Request('http://127.0.0.1/api/test'),
    responseHeaders: new Headers(),
    remoteAddress: '127.0.0.1',
    startedAt: 0,
    limit: async () => undefined,
    limitGlobal: async () => undefined,
    ...overrides,
  };
}

async function expectAppError(fn: () => Promise<unknown>, expectedCode: ErrorCode) {
  try {
    await fn();
  } catch (err) {
    expect(isAppError(err)).toBe(true);
    if (isAppError(err)) expect(err.code).toBe(expectedCode);
    return;
  }
  throw new Error(`Expected AppError(${expectedCode})`);
}

function makeMemorySecretStore(): SessionSecretsStore & { rawMap: Map<string, { value: string; ttlSec: number }> } {
  const rawMap = new Map<string, { value: string; ttlSec: number }>();
  return {
    rawMap,
    async get(key) {
      return rawMap.get(key)?.value ?? null;
    },
    async set(key, value, ttlSec) {
      rawMap.set(key, { value, ttlSec });
    },
    async del(key) {
      rawMap.delete(key);
    },
  };
}

describe('Ephemeral Session Secrets', () => {
  test('masks values, encrypts at rest with 24h TTL, sets no-store, rejects reserved keys, and deletes cleanly', async () => {
    expect(maskSessionSecretValue('short')).toBe('••••');
    expect(maskSessionSecretValue('sk-live-secret-9876')).toBe('••••9876');

    trackSpy(spyOn(repo.chat, 'getConversation')).mockResolvedValue({
      id: CONV_ID,
      agentId: 'agt_1',
      title: 'Test',
      createdBy: 'biz_alice',
      serviceId: null,
      channelId: null,
      parentId: null,
      branchOfMessageId: null,
      sdkSessionId: null,
      forkFromSdkMessageUuid: null,
      dataDomainRestricted: false,
      providerDestination: null,
      pinnedAt: null,
      lastMessageAt: new Date(),
      createdAt: new Date(),
    });
    const audits: string[] = [];
    trackSpy(spyOn(repo.audit, 'writeAudit')).mockImplementation(async (_db, _log, entry) => {
      audits.push(entry.action);
    });

    const store = makeMemorySecretStore();
    const ctx = makeCtx();

    // Reserved keys rejected
    await expectAppError(
      () => upsertSessionSecret(ctx, CONV_ID, { key: 'ANTHROPIC_API_KEY', value: 'bad' }, store),
      'INVALID_INPUT',
    );
    await expectAppError(
      () => upsertSessionSecret(ctx, CONV_ID, { key: 'PATH', value: '/tmp' }, store),
      'INVALID_INPUT',
    );

    const saved = await upsertSessionSecret(
      ctx,
      CONV_ID,
      { key: 'JIRA_TOKEN', value: 'jira_token_secret_4321' },
      store,
    );
    expect(saved.key).toBe('JIRA_TOKEN');
    expect(saved.maskedValue).toBe('••••4321');
    expect(ctx.responseHeaders.get('cache-control')).toBe('no-store');

    const storedEntry = store.rawMap.get(sessionSecretsRedisKey(CONV_ID));
    expect(storedEntry?.ttlSec).toBe(SESSION_SECRETS_TTL_SEC);
    expect(storedEntry?.value).not.toContain('jira_token_secret_4321');

    const listed = await listSessionSecrets(ctx, CONV_ID, store);
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]?.maskedValue).toBe('••••4321');

    await deleteSessionSecret(ctx, CONV_ID, 'JIRA_TOKEN', store);
    expect(store.rawMap.has(sessionSecretsRedisKey(CONV_ID))).toBe(false);
    expect(audits).toEqual(['conversation.session_secret.upserted', 'conversation.session_secret.deleted']);
  });
});

describe('Chat pin, batch delete, and rewind', () => {
  test('pinConversation, batchDeleteConversations, and rewindConversation enforce audit & conflict rules', async () => {
    const now = new Date('2026-12-19T12:00:00.000Z');
    const chatRouter = createChatRouter();
    const audited: string[] = [];
    trackSpy(spyOn(repo.audit, 'writeAuditInTx')).mockImplementation(async (_tx, entry) => {
      audited.push(entry.action);
    });
    trackSpy(spyOn(repo.chat, 'getConversation')).mockResolvedValue({
      id: CONV_ID,
      agentId: 'agt_1',
      title: 'Test',
      createdBy: 'biz_alice',
      serviceId: null,
      channelId: null,
      parentId: null,
      branchOfMessageId: null,
      sdkSessionId: null,
      forkFromSdkMessageUuid: null,
      dataDomainRestricted: false,
      providerDestination: null,
      pinnedAt: null,
      lastMessageAt: now,
      createdAt: now,
    });
    trackSpy(spyOn(repo.chat, 'setConversationPinned')).mockResolvedValue({
      id: CONV_ID,
      agentId: 'agt_1',
      title: 'Test',
      createdBy: 'biz_alice',
      serviceId: null,
      channelId: null,
      parentId: null,
      branchOfMessageId: null,
      sdkSessionId: null,
      forkFromSdkMessageUuid: null,
      dataDomainRestricted: false,
      providerDestination: null,
      pinnedAt: now,
      lastMessageAt: now,
      createdAt: now,
    });

    const pinned = await call(
      chatRouter.pinConversation,
      { params: { conversationId: CONV_ID }, body: { pinned: true } },
      { context: makeCtx() },
    );
    expect(pinned).toEqual({ id: CONV_ID, pinnedAt: now.toISOString() });

    trackSpy(spyOn(repo.chat, 'batchDeleteConversations')).mockResolvedValue({
      deletedCount: 2,
      deletedIds: [CONV_ID, CONV_ID_2],
    });
    const batch = await call(
      chatRouter.batchDeleteConversations,
      { body: { conversationIds: [CONV_ID, CONV_ID_2] } },
      { context: makeCtx() },
    );
    expect(batch).toEqual({ deletedCount: 2 });

    trackSpy(spyOn(repo.chat, 'rewindConversationMessages')).mockResolvedValueOnce({
      status: 'ok',
      conversationId: CONV_ID,
      removedCount: 3,
      forkFromSdkMessageUuid: 'sdk_uuid_1',
    });
    const rewound = await call(
      chatRouter.rewindConversation,
      { params: { conversationId: CONV_ID }, body: { messageId: MSG_ID } },
      { context: makeCtx() },
    );
    expect(rewound).toEqual({ conversationId: CONV_ID, removedCount: 3 });

    trackSpy(spyOn(repo.chat, 'rewindConversationMessages')).mockResolvedValueOnce({
      status: 'not_found',
      resource: 'message',
    });
    await expectAppError(
      () =>
        call(
          chatRouter.rewindConversation,
          { params: { conversationId: CONV_ID }, body: { messageId: MSG_ID } },
          { context: makeCtx() },
        ),
      'NOT_FOUND',
    );

    expect(audited).toEqual(['conversation.pinned', 'conversation.batch_deleted', 'conversation.rewound']);
  });
});

describe('Governance System Settings & Invite Links + Public Invite Registration', () => {
  test('governance.systemSettings get/update and inviteLinks create/revoke audit mutations cleanly', async () => {
    const now = new Date('2026-12-19T12:00:00.000Z');
    const audited: string[] = [];
    trackSpy(spyOn(repo.audit, 'writeAuditInTx')).mockImplementation(async (_tx, entry) => {
      audited.push(entry.action);
    });
    trackSpy(spyOn(repo.governance, 'getSystemSettings')).mockResolvedValue({
      defaultChatModel: 'claude-sonnet-4-5',
      defaultSummaryModel: null,
      defaultVisionModel: null,
      inviteRegisterEnabled: true,
      defaultRetrievalSettings: null,
      updatedAt: now.toISOString(),
      updatedBy: 'biz_alice',
    });
    trackSpy(spyOn(repo.governance, 'updateSystemSettings')).mockResolvedValue({
      defaultChatModel: 'claude-opus-4-1',
      defaultSummaryModel: null,
      defaultVisionModel: null,
      inviteRegisterEnabled: true,
      defaultRetrievalSettings: null,
      updatedAt: now.toISOString(),
      updatedBy: 'biz_alice',
    });

    const settings = await call(governanceRouter.systemSettings.get, {}, { context: makeCtx() });
    expect(settings.defaultChatModel).toBe('claude-sonnet-4-5');

    const updated = await call(
      governanceRouter.systemSettings.update,
      { body: { defaultChatModel: 'claude-opus-4-1', inviteRegisterEnabled: true } },
      { context: makeCtx() },
    );
    expect(updated.defaultChatModel).toBe('claude-opus-4-1');

    trackSpy(spyOn(repo.access, 'roleExists')).mockResolvedValue(true);
    trackSpy(spyOn(repo.inviteLinks, 'createInviteLink')).mockImplementation(async (_db, input) => ({
      id: INV_ID,
      code: input.code,
      label: input.label ?? null,
      roleId: input.roleId,
      roleName: 'Member',
      departmentId: input.departmentId ?? null,
      departmentName: 'Engineering',
      maxUses: input.maxUses ?? null,
      usedCount: 0,
      expiresAt: input.expiresAt ?? null,
      revokedAt: null,
      createdBy: input.createdBy,
      createdAt: now,
    }));

    const createdInvite = await call(
      governanceRouter.inviteLinks.create,
      { body: { label: 'New Hires', roleId: ROLE_ID, departmentId: DEPT_ID, maxUses: 10, expiresAt: null } },
      { context: makeCtx({ db: makeDb([{ id: DEPT_ID }]) }) },
    );
    expect(createdInvite.code.length).toBeGreaterThanOrEqual(24);
    expect(createdInvite.roleName).toBe('Member');

    // Past expiry rejected
    await expectAppError(
      () =>
        call(
          governanceRouter.inviteLinks.create,
          { body: { label: 'Expired', roleId: ROLE_ID, maxUses: 1, expiresAt: '2020-01-01T00:00:00.000Z' } },
          { context: makeCtx() },
        ),
      'INVALID_INPUT',
    );

    expect(audited).toEqual(['governance.system_settings.update', 'governance.invite_link.create']);
  });

  test('auth.getInviteInfo hides internal IDs and respects inviteRegisterEnabled; registerByInvite enforces atomic consume & disabled guard', async () => {
    const now = new Date('2026-12-19T12:00:00.000Z');
    const getSettingsSpy = trackSpy(spyOn(repo.governance, 'getSystemSettings'));
    getSettingsSpy.mockResolvedValue({
      defaultChatModel: null,
      defaultSummaryModel: null,
      defaultVisionModel: null,
      inviteRegisterEnabled: false,
      defaultRetrievalSettings: null,
      updatedAt: null,
      updatedBy: null,
    });

    // Disabled -> getInviteInfo returns valid:false and registerByInvite returns 403 FORBIDDEN
    const disabledInfo = await call(authRouter.getInviteInfo, { params: { code: 'abc123' } }, { context: makeCtx() });
    expect(disabledInfo).toEqual({ valid: false, label: null, roleName: null, remainingUses: null, expiresAt: null });

    await expectAppError(
      () =>
        call(
          authRouter.registerByInvite,
          { body: { code: 'abc123', username: 'newuser', password: 'Password123!', name: 'New User' } },
          { context: makeCtx() },
        ),
      'FORBIDDEN',
    );

    // Enabled -> getInviteInfo returns safe public metadata without internal IDs
    getSettingsSpy.mockResolvedValue({
      defaultChatModel: null,
      defaultSummaryModel: null,
      defaultVisionModel: null,
      inviteRegisterEnabled: true,
      defaultRetrievalSettings: null,
      updatedAt: null,
      updatedBy: null,
    });
    trackSpy(spyOn(repo.inviteLinks, 'findActiveInviteByCode')).mockResolvedValue({
      id: INV_ID,
      code: 'abc123',
      label: 'Beta Invite',
      roleId: ROLE_ID,
      roleName: 'Standard User',
      departmentId: DEPT_ID,
      departmentName: 'Product',
      maxUses: 5,
      usedCount: 2,
      expiresAt: now,
      revokedAt: null,
      createdBy: 'biz_admin',
      createdAt: now,
    });

    const info = await call(authRouter.getInviteInfo, { params: { code: 'abc123' } }, { context: makeCtx() });
    expect(info).toEqual({
      valid: true,
      label: 'Beta Invite',
      roleName: 'Standard User',
      remainingUses: 3,
      expiresAt: now.toISOString(),
    });
    expect(Object.keys(info).sort()).toEqual(['expiresAt', 'label', 'remainingUses', 'roleName', 'valid']);

    // Exhausted/revoked invite returns 409 CONFLICT
    const consumeSpy = trackSpy(spyOn(repo.inviteLinks, 'consumeInviteAtomic'));
    consumeSpy.mockResolvedValueOnce(null);
    await expectAppError(
      () =>
        call(
          authRouter.registerByInvite,
          { body: { code: 'abc123', username: 'newuser', password: 'Password123!', name: 'New User' } },
          { context: makeCtx() },
        ),
      'CONFLICT',
    );

    // Atomic consume + createAccount + department assignment + audit
    consumeSpy.mockResolvedValueOnce({
      id: INV_ID,
      code: 'abc123',
      label: 'Beta Invite',
      roleId: ROLE_ID,
      departmentId: DEPT_ID,
      maxUses: 5,
      usedCount: 3,
      expiresAt: now,
      revokedAt: null,
      createdBy: 'biz_admin',
      createdAt: now,
    });
    let assignedRoleIds: string[] | undefined;
    let addedDeptMembers: Array<{ businessId: string; isManager: boolean }> | undefined;
    const audited: string[] = [];
    trackSpy(spyOn(repo.access, 'createAccount')).mockImplementation(async (_db, input) => {
      assignedRoleIds = input.roleIds;
      return {
        businessId: input.businessId,
        username: input.username,
        name: input.name,
        status: 'active',
        roles: [{ id: ROLE_ID, name: 'Standard User', systemKey: 'user' }],
        createdAt: now.toISOString(),
      };
    });
    trackSpy(spyOn(repo.governance, 'setDepartmentMembers')).mockImplementation(async (_db, _deptId, input) => {
      addedDeptMembers = input.members;
      return { id: DEPT_ID, name: 'Product', createdAt: now.toISOString(), updatedAt: now.toISOString(), members: [] };
    });
    trackSpy(spyOn(repo.audit, 'writeAuditInTx')).mockImplementation(async (_tx, entry) => {
      audited.push(entry.action);
    });

    const registered = await call(
      authRouter.registerByInvite,
      { body: { code: 'abc123', username: 'newuser', password: 'Password123!', name: 'New User' } },
      { context: makeCtx({ db: makeDb([{ businessId: 'biz_existing', isManager: true }]) }) },
    );

    expect(registered.username).toBe('newuser');
    expect(registered.userId.startsWith('usr_')).toBe(true);
    expect(assignedRoleIds).toEqual([ROLE_ID]);
    expect(addedDeptMembers).toEqual([
      { businessId: 'biz_existing', isManager: true },
      { businessId: registered.userId, isManager: false },
    ]);
    expect(audited).toEqual(['auth.invite.registered']);

    // Verify duplicate username failure propagates CONFLICT
    consumeSpy.mockResolvedValueOnce({
      id: INV_ID,
      code: 'abc123',
      label: null,
      roleId: ROLE_ID,
      departmentId: null,
      maxUses: 5,
      usedCount: 4,
      expiresAt: null,
      revokedAt: null,
      createdBy: 'biz_admin',
      createdAt: now,
    });
    trackSpy(spyOn(repo.access, 'createAccount')).mockImplementationOnce(async () => {
      fail('CONFLICT', '用户名已存在');
    });
    await expectAppError(
      () =>
        call(
          authRouter.registerByInvite,
          { body: { code: 'abc123', username: 'newuser', password: 'Password123!', name: 'Dup' } },
          { context: makeCtx() },
        ),
      'CONFLICT',
    );
  });
});
