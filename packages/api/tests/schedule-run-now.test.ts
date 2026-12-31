import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import { getOpenAPIMeta, getRouteMeta } from '@agentport/contract/access';
import { opsContract } from '@agentport/contract/ops';
import { AppError } from '@agentport/core';
import { createServiceLogger } from '@agentport/core/logger';
import { type Database, newId, repo } from '@agentport/db';
import type { PermissionGrant, Principal } from '@agentport/shared';
import { call } from '@orpc/server';

import type { Config } from '../src/config.js';
import type { AuthService } from '../src/http/auth.js';
import type { RequestContext } from '../src/http/context.js';
import { createOpenAPIHandler } from '../src/http/orpc.js';
import { opsRouter } from '../src/modules/ops/router.js';
import * as enqueueMod from '../src/modules/runs/enqueue.js';

const silentLogger = createServiceLogger({ service: 'api', env: 'test', version: '0.0.0', level: 'silent' });
const testConfig = { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' } as Config;
const spies: Array<{ mockRestore(): void }> = [];

afterEach(() => {
  while (spies.length > 0) spies.pop()?.mockRestore();
});

const ACTIVE_AGENT_RELATION = {
  exists: true,
  isDefault: false,
  ownerBusinessId: 'biz_alice',
  canUse: true,
  canMaintain: true,
  organizationVisible: true,
  inactive: false,
};

function makeUserPrincipal(grants: PermissionGrant[], businessId = 'biz_alice'): Principal {
  return {
    kind: 'user',
    authUserId: 'usr_1',
    businessId,
    username: 'alice',
    name: 'Alice',
    roles: [{ id: 'role_ops', name: 'Ops', systemKey: null }],
    grants,
  };
}

function makeContext(principal: Principal | null, path = '/api/schedules/sch_1/run'): RequestContext {
  return {
    db: {} as Database,
    client: {} as RequestContext['client'],
    config: testConfig,
    log: silentLogger,
    auth: {} as AuthService,
    authenticate: async () => undefined,
    principal,
    request: new Request(`http://127.0.0.1${path}`, { method: 'POST' }),
    requestId: 'req_sch_run_1',
    responseHeaders: new Headers(),
    remoteAddress: '127.0.0.1',
    startedAt: Date.now(),
    limit: async () => undefined,
    limitGlobal: async () => undefined,
  };
}

function makeScheduleRow(overrides: Partial<Awaited<ReturnType<typeof repo.ops.createSchedule>>> = {}) {
  const now = new Date('2026-12-01T00:00:00.000Z');
  return {
    id: newId('schedule'),
    agentId: newId('agent'),
    name: '每日晨报',
    cron: '0 9 * * *',
    timezone: 'Asia/Shanghai',
    missedPolicy: 'skip' as const,
    prompt: '汇总昨日核心指标',
    enabled: true,
    createdBy: 'biz_alice',
    executeAsBusinessId: 'biz_alice',
    lastRunAt: null,
    nextDueAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('opsContract.schedules.runNow & opsRouter.schedules.runNow', () => {
  test('declares POST /schedules/{id}/run returning 201 with schedules.manage permission', () => {
    const route = getOpenAPIMeta(opsContract.schedules.runNow);
    const meta = getRouteMeta(opsContract.schedules.runNow);
    expect(route?.method).toBe('POST');
    expect(route?.path).toBe('/schedules/{id}/run');
    expect(route?.successStatus).toBe(201);
    expect(meta?.access).toEqual({ kind: 'permission', permissionId: 'schedules.manage' });
  });

  test('claims schedule trigger, enqueues run, records manual audit, and returns 201 { runId, conversationId }', async () => {
    const schedule = makeScheduleRow({ lastRunAt: new Date('2026-12-10T09:00:00.000Z') });
    let claimArg: Parameters<typeof repo.ops.claimScheduleTrigger>[1] | undefined;
    let enqueuedPayload: Parameters<typeof enqueueMod.enqueueRunOrRollback>[1] | undefined;
    let auditEntry: Parameters<typeof repo.audit.writeAudit>[2] | undefined;

    spies.push(
      spyOn(repo.ops, 'getSchedule').mockResolvedValue(schedule),
      spyOn(repo.access, 'getAgentRelation').mockResolvedValue(ACTIVE_AGENT_RELATION),
      spyOn(repo.security, 'listEnabledContentPolicies').mockResolvedValue([]),
      spyOn(repo.ops, 'claimScheduleTrigger').mockImplementation(async (_db, arg) => {
        claimArg = arg;
        return 'claimed';
      }),
      spyOn(enqueueMod, 'enqueueRunOrRollback').mockImplementation(async (_c, payload) => {
        enqueuedPayload = payload;
      }),
      spyOn(repo.audit, 'writeAudit').mockImplementation(async (_db, _log, entry) => {
        auditEntry = entry;
      }),
    );

    const path = `/api/schedules/${schedule.id}/run`;
    const ctx = makeContext(
      makeUserPrincipal([
        { permissionId: 'schedules.read', scope: 'platform' },
        { permissionId: 'schedules.manage', scope: 'platform' },
      ]),
      path,
    );
    const handler = createOpenAPIHandler(opsRouter);
    const res = await handler.handle(ctx.request, { prefix: '/api', context: ctx });
    expect(res.matched).toBe(true);
    expect(res.response?.status).toBe(201);
    const result = (await res.response?.json()) as { runId: string; conversationId: string };

    expect(result.runId.startsWith('run_')).toBe(true);
    expect(result.conversationId.startsWith('conv_')).toBe(true);
    expect(claimArg).toMatchObject({
      scheduleId: schedule.id,
      runId: result.runId,
      conversationId: result.conversationId,
      prompt: schedule.prompt,
    });
    expect(claimArg?.triggerAt).toBeGreaterThan(schedule.lastRunAt?.getTime() ?? 0);
    expect(enqueuedPayload).toEqual({
      runId: result.runId,
      agentId: schedule.agentId,
      conversationId: result.conversationId,
      prompt: schedule.prompt,
    });
    expect(auditEntry).toMatchObject({
      actor: 'biz_alice',
      action: 'schedule.triggered_manually',
      target: schedule.id,
      status: 'ok',
      requestId: 'req_sch_run_1',
      input: {
        runId: result.runId,
        conversationId: result.conversationId,
        agentId: schedule.agentId,
        manual: true,
      },
    });
  });

  test('returns NOT_FOUND (404) when schedule does not exist', async () => {
    const claimSpy = spyOn(repo.ops, 'claimScheduleTrigger');
    spies.push(spyOn(repo.ops, 'getSchedule').mockResolvedValue(null), claimSpy);

    const ctx = makeContext(
      makeUserPrincipal([
        { permissionId: 'schedules.read', scope: 'platform' },
        { permissionId: 'schedules.manage', scope: 'platform' },
      ]),
    );
    const err = await call(opsRouter.schedules.runNow, { params: { id: newId('schedule') } }, { context: ctx }).catch(
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(AppError);
    expect(err).toMatchObject({ code: 'NOT_FOUND', status: 404 });
    expect(claimSpy).not.toHaveBeenCalled();
  });

  test('denies caller lacking schedules.manage (403) or outside agent scope (404)', async () => {
    const schedule = makeScheduleRow();
    const claimSpy = spyOn(repo.ops, 'claimScheduleTrigger');
    spies.push(
      spyOn(repo.ops, 'getSchedule').mockResolvedValue(schedule),
      spyOn(repo.access, 'getAgentRelation').mockResolvedValue({
        exists: true,
        isDefault: false,
        ownerBusinessId: 'biz_owner',
        canUse: false,
        canMaintain: false,
        organizationVisible: false,
        inactive: false,
      }),
      claimSpy,
    );

    const handler = createOpenAPIHandler(opsRouter);
    const path = `/api/schedules/${schedule.id}/run`;
    const readOnlyCtx = makeContext(makeUserPrincipal([{ permissionId: 'schedules.read', scope: 'platform' }]), path);
    const forbiddenRes = await handler.handle(readOnlyCtx.request, { prefix: '/api', context: readOnlyCtx });
    expect(forbiddenRes.matched).toBe(true);
    expect(forbiddenRes.response?.status).toBe(403);
    expect(await forbiddenRes.response?.json()).toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const outOfScopeCtx = makeContext(
      makeUserPrincipal(
        [
          { permissionId: 'schedules.read', scope: 'owned_agents' },
          { permissionId: 'schedules.manage', scope: 'owned_agents' },
        ],
        'biz_other',
      ),
      path,
    );
    const scopeErr = await call(
      opsRouter.schedules.runNow,
      { params: { id: schedule.id } },
      { context: outOfScopeCtx },
    ).catch((e: unknown) => e);
    expect(scopeErr).toBeInstanceOf(AppError);
    expect(scopeErr).toMatchObject({ code: 'NOT_FOUND', status: 404 });
    expect(claimSpy).not.toHaveBeenCalled();
  });

  test('rejects disabled schedule with CONFLICT and archived/disabled agent with AGENT_DISABLED', async () => {
    const disabledSchedule = makeScheduleRow({ enabled: false });
    const enqueueSpy = spyOn(enqueueMod, 'enqueueRunOrRollback');
    spies.push(
      spyOn(repo.ops, 'getSchedule').mockResolvedValue(disabledSchedule),
      spyOn(repo.access, 'getAgentRelation').mockResolvedValue(ACTIVE_AGENT_RELATION),
      spyOn(repo.security, 'listEnabledContentPolicies').mockResolvedValue([]),
      enqueueSpy,
    );

    const ctx = makeContext(
      makeUserPrincipal([
        { permissionId: 'schedules.read', scope: 'platform' },
        { permissionId: 'schedules.manage', scope: 'platform' },
      ]),
    );
    const disabledErr = await call(
      opsRouter.schedules.runNow,
      { params: { id: disabledSchedule.id } },
      { context: ctx },
    ).catch((e: unknown) => e);
    expect(disabledErr).toBeInstanceOf(AppError);
    expect(disabledErr).toMatchObject({ code: 'CONFLICT', status: 409 });

    const activeSchedule = makeScheduleRow({ enabled: true });
    spies.push(
      spyOn(repo.ops, 'getSchedule').mockResolvedValue(activeSchedule),
      spyOn(repo.ops, 'claimScheduleTrigger').mockResolvedValue('agent_disabled'),
    );
    const agentErr = await call(
      opsRouter.schedules.runNow,
      { params: { id: activeSchedule.id } },
      { context: ctx },
    ).catch((e: unknown) => e);
    expect(agentErr).toBeInstanceOf(AppError);
    expect(agentErr).toMatchObject({ code: 'AGENT_DISABLED', status: 409 });
    expect(enqueueSpy).not.toHaveBeenCalled();
  });

  test('rejects budget exhaustion with BUDGET_EXCEEDED without enqueuing', async () => {
    const schedule = makeScheduleRow();
    const enqueueSpy = spyOn(enqueueMod, 'enqueueRunOrRollback');
    spies.push(
      spyOn(repo.ops, 'getSchedule').mockResolvedValue(schedule),
      spyOn(repo.access, 'getAgentRelation').mockResolvedValue(ACTIVE_AGENT_RELATION),
      spyOn(repo.security, 'listEnabledContentPolicies').mockResolvedValue([]),
      spyOn(repo.ops, 'claimScheduleTrigger').mockResolvedValue('budget_exceeded'),
      enqueueSpy,
    );

    const ctx = makeContext(
      makeUserPrincipal([
        { permissionId: 'schedules.read', scope: 'platform' },
        { permissionId: 'schedules.manage', scope: 'platform' },
      ]),
    );
    const err = await call(opsRouter.schedules.runNow, { params: { id: schedule.id } }, { context: ctx }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AppError);
    expect(err).toMatchObject({ code: 'BUDGET_EXCEEDED', status: 409 });
    expect(enqueueSpy).not.toHaveBeenCalled();
  });
});
