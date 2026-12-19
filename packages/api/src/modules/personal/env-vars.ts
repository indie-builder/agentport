import { decryptSecrets, encryptSecrets, fail } from '@agentport/core';
import { repo } from '@agentport/db';
import * as S from '@agentport/shared';

import { requireUser } from '../../http/access.js';
import { auditedMutation } from '../../http/audit.js';
import type { RequestContext } from '../../http/context.js';

export function maskEnvVarValue(plaintext: string): string {
  if (plaintext.length <= 6) return '••••';
  return `••••${plaintext.slice(-4)}`;
}

async function toWireEnvVar(row: repo.userEnvVars.UserEnvVarRow, secretKey: string): Promise<S.UserEnvVar> {
  let maskedValue = '••••';
  let hasValue = row.encryptedValue.length > 0;
  if (hasValue) {
    try {
      const { value } = await decryptSecrets(row.encryptedValue, secretKey);
      if (value !== undefined && value.length > 0) maskedValue = maskEnvVarValue(value);
      else hasValue = false;
    } catch {
      maskedValue = '••••';
    }
  }
  return {
    id: row.id,
    key: row.key,
    maskedValue,
    hasValue,
    description: row.description,
    scope: row.scope,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function listUserEnvVars(
  c: RequestContext,
  scope?: S.UserEnvVarScope,
): Promise<{ items: S.UserEnvVar[] }> {
  const user = requireUser(c);
  const rows = await repo.userEnvVars.listByUser(c.db, user.businessId, scope);
  const items = await Promise.all(rows.map((r) => toWireEnvVar(r, c.config.APP_SECRET_KEY)));
  return { items };
}

export async function upsertUserEnvVar(c: RequestContext, body: S.UserEnvVarUpsertInput): Promise<S.UserEnvVar> {
  const user = requireUser(c);
  if (S.isReservedSandboxEnvKey(body.key)) {
    fail('INVALID_INPUT', `环境变量 ${body.key} 为系统保留键，禁止自定义`, { path: '/body/key' });
  }
  const encryptedValue = await encryptSecrets({ value: body.value }, c.config.APP_SECRET_KEY);
  const row = await auditedMutation<repo.userEnvVars.UserEnvVarRow>(
    c,
    {
      domain: 'personal.env_var',
      action: 'upserted',
      target: (r) => r.id,
      input: { key: body.key, scope: body.scope },
    },
    (tx) =>
      repo.userEnvVars.upsert(tx, {
        userId: user.businessId,
        key: body.key,
        encryptedValue,
        description: body.description,
        scope: body.scope,
      }),
  );
  return {
    id: row.id,
    key: row.key,
    maskedValue: maskEnvVarValue(body.value),
    hasValue: body.value.length > 0,
    description: row.description,
    scope: row.scope,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function deleteUserEnvVar(c: RequestContext, id: string): Promise<void> {
  const user = requireUser(c);
  await c.db.transaction(async (tx) => {
    const deleted = await repo.userEnvVars.remove(tx, user.businessId, id);
    if (deleted) {
      await repo.audit.writeAuditInTx(tx, {
        actor: user.businessId,
        action: 'personal.env_var.deleted',
        target: id,
        status: 'ok',
        requestId: c.requestId,
      });
    }
  });
}
