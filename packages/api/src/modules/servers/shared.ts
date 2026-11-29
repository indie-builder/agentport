import { fail } from '@agentport/core';
import { assertSafeUrl, assertServerEndpoint } from '@agentport/core/net-guard';
import { repo as dbRepo } from '@agentport/db';
import type { PermissionId, ResourceAccessLevel } from '@agentport/shared';
import { actorOf, type RequestContext } from '../../http/context.js';
import { loadAuthorizedResource } from '../../http/route-helpers.js';

export const serverNameConflictMessage = '该名称已被其他 MCP Server 占用，请换一个';

export function authorizedServer(
  context: RequestContext,
  id: string,
  permissionId: PermissionId,
  level: ResourceAccessLevel,
) {
  return loadAuthorizedResource({
    context,
    load: () => dbRepo.servers.getServer(context.db, id),
    permissionId,
    kind: 'server',
    level,
    resource: 'server',
  });
}

export function auditServer(
  context: RequestContext,
  action: string,
  target: string | undefined,
  input?: unknown,
  extra?: { status?: 'ok' | 'error'; durationMs?: number; detail?: Record<string, unknown> },
) {
  return dbRepo.audit.writeAudit(context.db, context.log, {
    actor: actorOf(context),
    action,
    ...(target === undefined ? {} : { target }),
    ...(input === undefined ? {} : { input }),
    ...(extra?.detail === undefined ? {} : { detail: extra.detail }),
    ...(extra?.durationMs === undefined ? {} : { durationMs: extra.durationMs }),
    status: extra?.status ?? 'ok',
    requestId: context.requestId,
  });
}

export function assertUserManagedServer(row: dbRepo.servers.ServerRow): void {
  if (row.kind === 'knowledge' || row.kind === 'data_domain') {
    fail(
      'FORBIDDEN',
      row.kind === 'knowledge' ? '知识库连接由知识库设置管理' : '数据域连接由数据域设置管理',
    );
  }
}

export function assertGeneratedServer(row: { kind: string }, message: string): void {
  if (row.kind !== 'generated') fail('INVALID_INPUT', message);
}

export async function assertServerUrl(
  kind: string,
  targetUrl: string | undefined,
  config: RequestContext['config'],
): Promise<void> {
  if (kind === 'http' && targetUrl !== undefined) {
    await assertSafeUrl(targetUrl, config.NODE_ENV);
  } else if (kind === 'generated' && targetUrl !== undefined) {
    await assertServerEndpoint(targetUrl, {
      nodeEnv: config.NODE_ENV,
      allowlist: config.GENERATED_PRIVATE_HOST_ALLOWLIST,
    });
  }
}
