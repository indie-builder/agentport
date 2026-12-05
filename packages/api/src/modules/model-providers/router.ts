import { modelProvidersContract } from '@agentport/contract/model-providers';
import { decryptSecrets, encryptSecrets, fail } from '@agentport/core';
import { assertServerEndpoint } from '@agentport/core/net-guard';
import { repo } from '@agentport/db';
import {
  HTTP_URL_ONLY_MESSAGE,
  type ModelProvider,
  type ModelProviderUsage,
  PROVIDER_NETWORK_MESSAGE,
  PROVIDER_TIMEOUT_MESSAGE,
  providerErrorKindForStatus,
} from '@agentport/shared';
import { domainAudit } from '../../http/audit.js';
import type { RequestContext } from '../../http/context.js';
import { routerFor } from '../../http/orpc.js';
import { omitIso, toIso } from '../../lib/iso.js';

const os = routerFor(modelProvidersContract);
const mp = repo.platform;
const audit = domainAudit('model_provider');
const NOT_FOUND = '模型供应商不存在';
const ZERO: repo.platform.ProviderUsage = {
  requests: 0,
  costUsd: 0,
  inputTokens: 0,
  outputTokens: 0,
};
type Row = repo.platform.ModelProviderRow & { usage: repo.platform.ProviderUsage };

function toUsage(r: Row): ModelProviderUsage {
  const budgetUsd = r.monthlyBudgetUsd === null ? null : Number(r.monthlyBudgetUsd);
  return {
    providerId: r.id,
    ...r.usage,
    budgetUsd,
    budgetRatio: budgetUsd !== null && budgetUsd > 0 ? r.usage.costUsd / budgetUsd : null,
  };
}

function toApi(r: Row): ModelProvider {
  const state =
    r.lastErrorAt !== null && (r.lastSuccessAt === null || r.lastErrorAt > r.lastSuccessAt)
      ? 'unhealthy'
      : r.lastSuccessAt !== null
        ? 'healthy'
        : 'unknown';
  return omitIso(r, ['credentialEncrypted'], {
    monthlyBudgetUsd: r.monthlyBudgetUsd === null ? null : Number(r.monthlyBudgetUsd),
    alertRatio: Number(r.alertRatio),
    hasCredential: r.credentialEncrypted.length > 0,
    health: {
      state,
      checkedAt: toIso(r.lastErrorAt ?? r.lastSuccessAt),
      latencyMs: null,
      message: state === 'unhealthy' ? r.lastError : null,
    },
  });
}

async function assertBaseUrl(c: RequestContext, baseUrl: string) {
  await assertServerEndpoint(baseUrl, {
    nodeEnv: c.config.NODE_ENV,
    allowlist: c.config.MODEL_PROVIDER_PRIVATE_HOST_ALLOWLIST,
  });
  const url = new URL(baseUrl);
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    fail('INVALID_URL', HTTP_URL_ONLY_MESSAGE);
  if (url.username || url.password) fail('INVALID_URL', '模型端点不能包含用户名或密码');
  return url;
}

const needProvider = async (c: RequestContext, id: string) =>
  (await mp.getModelProvider(c.db, id)) ?? fail('NOT_FOUND', NOT_FOUND);

function modelsFrom(payload: unknown): string[] {
  if (typeof payload !== 'object' || payload === null) return [];
  const list = 'data' in payload ? payload.data : 'models' in payload ? payload.models : undefined;
  return Array.isArray(list)
    ? list.flatMap((e) =>
        typeof e === 'string'
          ? [e]
          : typeof e === 'object' && e !== null && 'id' in e && typeof e.id === 'string'
            ? [e.id]
            : [],
      )
    : [];
}

export const modelProvidersRouter = os.router({
  list: os.list.handler(async ({ context: c }) => (await mp.listModelProviders(c.db)).map(toApi)),
  usage: os.usage.handler(async ({ context: c }) =>
    (await mp.listModelProviders(c.db)).map(toUsage),
  ),
  create: os.create.handler(async ({ input: { body }, context: c }) => {
    const { credential, ...fields } = body;
    await assertBaseUrl(c, fields.baseUrl);
    const row = await mp.createModelProvider(c.db, {
      ...fields,
      credentialEncrypted: await encryptSecrets({ credential }, c.config.APP_SECRET_KEY),
    });
    await audit(c, 'created', row.id, fields);
    return toApi({ ...row, usage: ZERO });
  }),
  update: os.update.handler(async ({ input: { params, body }, context: c }) => {
    await needProvider(c, params.id);
    const { credential, ...p } = body;
    if (p.baseUrl !== undefined) await assertBaseUrl(c, p.baseUrl);
    const row = await mp.updateModelProvider(c.db, params.id, {
      ...(p.name !== undefined && { name: p.name }),
      ...(p.protocol !== undefined && { protocol: p.protocol }),
      ...(p.baseUrl !== undefined && { baseUrl: p.baseUrl }),
      ...(p.models !== undefined && { models: p.models }),
      ...(p.priority !== undefined && { priority: p.priority }),
      ...(p.enabled !== undefined && { enabled: p.enabled }),
      ...(p.monthlyBudgetUsd !== undefined && { monthlyBudgetUsd: p.monthlyBudgetUsd }),
      ...(p.alertRatio !== undefined && { alertRatio: p.alertRatio }),
      ...(credential !== undefined && {
        credentialEncrypted: await encryptSecrets({ credential }, c.config.APP_SECRET_KEY),
      }),
    });
    if (!row) fail('NOT_FOUND', NOT_FOUND);
    await audit(c, 'updated', row.id, p);
    const withUsage = (await mp.listModelProviders(c.db)).find((x) => x.id === row.id);
    return toApi(withUsage ?? { ...row, usage: ZERO });
  }),
  remove: os.remove.handler(async ({ input: { params }, context: c }) => {
    const res = await mp.deleteModelProvider(c.db, params.id);
    if (res === 'not_found') fail('NOT_FOUND', NOT_FOUND);
    if (res === 'in_use') fail('CONFLICT', '供应商已有历史请求、运行或审批引用，请改为停用');
    await audit(c, 'deleted', params.id);
  }),
  test: os.test.handler(async ({ input: { params }, context: c }) => {
    const row = await needProvider(c, params.id);
    const { credential } = await decryptSecrets(row.credentialEncrypted, c.config.APP_SECRET_KEY);
    if (credential === undefined) fail('SERVICE_UNAVAILABLE', '模型供应商凭证不可用');
    const target = await assertBaseUrl(c, row.baseUrl);
    target.pathname = `${target.pathname.replace(/\/+$/, '')}/v1/models`;
    target.search = '';
    target.hash = '';
    const started = performance.now();
    const finish = async (
      rec: Omit<repo.platform.ProviderRequestRecord, 'providerId' | 'durationMs'>,
      meta: Record<string, unknown>,
      out: { ok: boolean; message: string; models: string[] },
    ) => {
      const latencyMs = Math.round(performance.now() - started);
      await mp.recordProviderRequest(c.db, { providerId: row.id, durationMs: latencyMs, ...rec });
      await audit(c, 'tested', row.id, meta);
      return { ...out, latencyMs };
    };
    try {
      const res = await fetch(target, {
        headers: {
          accept: 'application/json',
          'x-api-key': credential,
          authorization: `Bearer ${credential}`,
          'anthropic-version': '2023-06-01',
        },
        signal: AbortSignal.timeout(5000),
        redirect: 'manual',
      });
      const payload: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        return finish(
          {
            statusCode: res.status,
            errorKind: providerErrorKindForStatus(res.status),
            error: `HTTP ${res.status}`,
          },
          { ok: false, statusCode: res.status },
          { ok: false, message: `上游返回 HTTP ${res.status}`, models: [] },
        );
      }
      return finish(
        { statusCode: res.status },
        { ok: true, statusCode: res.status },
        { ok: true, message: '连接成功', models: modelsFrom(payload) },
      );
    } catch (err) {
      const to = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      const errorKind = to ? 'timeout' : 'network';
      return finish(
        { errorKind, error: to ? PROVIDER_TIMEOUT_MESSAGE : PROVIDER_NETWORK_MESSAGE },
        { ok: false, errorKind },
        { ok: false, message: to ? '连接超时（5 秒）' : '无法连接模型端点', models: [] },
      );
    }
  }),
});
