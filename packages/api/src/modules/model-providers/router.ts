import { modelProvidersContract } from '@agentport/contract/model-providers';
import { decryptSecrets, encryptSecrets, fail } from '@agentport/core';
import { assertServerEndpoint } from '@agentport/core/net-guard';
import { isRecord } from '@agentport/core/record';
import { repo, schema } from '@agentport/db';
import {
  HTTP_URL_ONLY_MESSAGE,
  PROVIDER_NETWORK_MESSAGE,
  PROVIDER_TIMEOUT_MESSAGE,
  providerErrorKindForStatus,
} from '@agentport/shared';
import { desc, gte, isNotNull, sql } from 'drizzle-orm';

import { domainAudit } from '../../http/audit.js';
import type { RequestContext } from '../../http/context.js';
import { routerFor } from '../../http/orpc.js';
import { computeProviderFailoverItem, countConsecutiveFailures, FAILOVER_WINDOW_MINUTES } from './failover.js';

const os = routerFor(modelProvidersContract);
const mp = repo.platform;
const audit = domainAudit('model_provider');
const NOT_FOUND = '模型供应商不存在';
const ZERO: repo.platform.ProviderUsage = { requests: 0, costUsd: 0, inputTokens: 0, outputTokens: 0 };
type Row = repo.platform.ModelProviderRow & { usage: repo.platform.ProviderUsage };

function toApi({ credentialEncrypted, ...r }: Row) {
  const state =
    r.lastErrorAt !== null && (r.lastSuccessAt === null || r.lastErrorAt > r.lastSuccessAt)
      ? ('unhealthy' as const)
      : r.lastSuccessAt !== null
        ? ('healthy' as const)
        : ('unknown' as const);
  return {
    ...r,
    monthlyBudgetUsd: r.monthlyBudgetUsd === null ? null : Number(r.monthlyBudgetUsd),
    alertRatio: Number(r.alertRatio),
    hasCredential: credentialEncrypted.length > 0,
    health: {
      state,
      checkedAt: r.lastErrorAt ?? r.lastSuccessAt,
      latencyMs: null,
      message: state === 'unhealthy' ? r.lastError : null,
    },
  };
}

async function assertBaseUrl(c: RequestContext, baseUrl: string) {
  await assertServerEndpoint(baseUrl, {
    nodeEnv: c.config.NODE_ENV,
    allowlist: c.config.MODEL_PROVIDER_PRIVATE_HOST_ALLOWLIST,
  });
  const url = new URL(baseUrl);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') fail('INVALID_URL', HTTP_URL_ONLY_MESSAGE);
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
    (await mp.listModelProviders(c.db)).map((r) => {
      const budgetUsd = r.monthlyBudgetUsd === null ? null : Number(r.monthlyBudgetUsd);
      return {
        providerId: r.id,
        ...r.usage,
        budgetUsd,
        budgetRatio: budgetUsd !== null && budgetUsd > 0 ? r.usage.costUsd / budgetUsd : null,
      };
    }),
  ),
  create: os.create.handler(
    async ({
      input: {
        body: { credential, ...fields },
      },
      context: c,
    }) => {
      await assertBaseUrl(c, fields.baseUrl);
      const row = await mp.createModelProvider(c.db, {
        ...fields,
        credentialEncrypted: await encryptSecrets({ credential }, c.config.APP_SECRET_KEY),
      });
      await audit(c, 'created', row.id, fields);
      return toApi({ ...row, usage: ZERO });
    },
  ),
  update: os.update.handler(
    async ({
      input: {
        params,
        body: { credential, ...p },
      },
      context: c,
    }) => {
      await needProvider(c, params.id);
      if (p.baseUrl !== undefined) await assertBaseUrl(c, p.baseUrl);
      const patch = Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined));
      const row =
        (await mp.updateModelProvider(c.db, params.id, {
          ...patch,
          ...(credential !== undefined && {
            credentialEncrypted: await encryptSecrets({ credential }, c.config.APP_SECRET_KEY),
          }),
        })) ?? fail('NOT_FOUND', NOT_FOUND);
      await audit(c, 'updated', row.id, p);
      return toApi((await mp.listModelProviders(c.db)).find((x) => x.id === row.id) ?? { ...row, usage: ZERO });
    },
  ),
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
    let res: Response;
    try {
      res = await fetch(target, {
        headers: {
          accept: 'application/json',
          'x-api-key': credential,
          authorization: `Bearer ${credential}`,
          'anthropic-version': '2023-06-01',
        },
        signal: AbortSignal.timeout(5000),
        redirect: 'manual',
      });
    } catch (err) {
      const to = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      const errorKind = to ? 'timeout' : 'network';
      return finish(
        { errorKind, error: to ? PROVIDER_TIMEOUT_MESSAGE : PROVIDER_NETWORK_MESSAGE },
        { ok: false, errorKind },
        { ok: false, message: to ? '连接超时（5 秒）' : '无法连接模型端点', models: [] },
      );
    }
    const payload: unknown = await res.json().catch(() => null);
    if (!res.ok)
      return finish(
        { statusCode: res.status, errorKind: providerErrorKindForStatus(res.status), error: `HTTP ${res.status}` },
        { ok: false, statusCode: res.status },
        { ok: false, message: `上游返回 HTTP ${res.status}`, models: [] },
      );
    return finish(
      { statusCode: res.status },
      { ok: true, statusCode: res.status },
      { ok: true, message: '连接成功', models: modelsFrom(payload) },
    );
  }),
  debug: os.debug.handler(async ({ input: { params, body }, context: c }) => {
    const row = await needProvider(c, params.id);
    const { credential } = await decryptSecrets(row.credentialEncrypted, c.config.APP_SECRET_KEY);
    if (credential === undefined) fail('SERVICE_UNAVAILABLE', '模型供应商凭证不可用');
    const target = await assertBaseUrl(c, row.baseUrl);
    target.pathname = `${target.pathname.replace(/\/+$/, '')}/v1/messages`;
    target.search = '';
    target.hash = '';
    const model = body.model ?? row.models[0] ?? 'claude-sonnet-4-20250514';
    const maxTokens = body.maxTokens ?? 256;
    const started = performance.now();

    let res: Response;
    try {
      res = await fetch(target, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'x-api-key': credential,
          authorization: `Bearer ${credential}`,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          max_tokens: maxTokens,
          messages: [{ role: 'user', content: body.prompt }],
        }),
        signal: AbortSignal.timeout(30_000),
        redirect: 'manual',
      });
    } catch (err) {
      const latencyMs = Math.round(performance.now() - started);
      const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      const errorKind = isTimeout ? 'timeout' : 'network';
      const errMsg = isTimeout ? PROVIDER_TIMEOUT_MESSAGE : PROVIDER_NETWORK_MESSAGE;
      await mp.recordProviderRequest(c.db, {
        providerId: row.id,
        model,
        durationMs: latencyMs,
        errorKind,
        error: errMsg,
      });
      await audit(c, 'debugged', row.id, { ok: false, model, errorKind, latencyMs });
      fail('UPSTREAM_FAILED', isTimeout ? '模型调试请求超时（30 秒）' : '无法连接模型端点');
    }

    const latencyMs = Math.round(performance.now() - started);
    const payload: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const upstreamMsg =
        isRecord(payload) && isRecord(payload.error) && typeof payload.error.message === 'string'
          ? payload.error.message
          : `HTTP ${res.status}`;
      await mp.recordProviderRequest(c.db, {
        providerId: row.id,
        model,
        statusCode: res.status,
        errorKind: providerErrorKindForStatus(res.status),
        error: upstreamMsg,
        durationMs: latencyMs,
      });
      await audit(c, 'debugged', row.id, { ok: false, model, statusCode: res.status, latencyMs });
      fail('UPSTREAM_FAILED', `上游返回 HTTP ${res.status}：${upstreamMsg}`);
    }

    let text = '';
    let resolvedModel = model;
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;
    if (isRecord(payload)) {
      if (typeof payload.model === 'string' && payload.model.trim()) resolvedModel = payload.model;
      if (Array.isArray(payload.content)) {
        text = payload.content
          .flatMap((block) =>
            isRecord(block) && block.type === 'text' && typeof block.text === 'string' ? [block.text] : [],
          )
          .join('');
      }
      if (isRecord(payload.usage)) {
        if (typeof payload.usage.input_tokens === 'number' && Number.isFinite(payload.usage.input_tokens)) {
          inputTokens = Math.max(0, Math.round(payload.usage.input_tokens));
        }
        if (typeof payload.usage.output_tokens === 'number' && Number.isFinite(payload.usage.output_tokens)) {
          outputTokens = Math.max(0, Math.round(payload.usage.output_tokens));
        }
      }
    }
    await mp.recordProviderRequest(c.db, {
      providerId: row.id,
      model: resolvedModel,
      statusCode: res.status,
      durationMs: latencyMs,
    });
    await audit(c, 'debugged', row.id, { ok: true, model: resolvedModel, latencyMs });
    return {
      text,
      model: resolvedModel,
      latencyMs,
      ...(inputTokens !== undefined && { inputTokens }),
      ...(outputTokens !== undefined && { outputTokens }),
    };
  }),
  failoverStatus: os.failoverStatus.handler(async ({ context: c }) => {
    const now = new Date();
    const win15m = new Date(now.getTime() - FAILOVER_WINDOW_MINUTES * 60_000);
    const win24h = new Date(now.getTime() - 24 * 3_600_000);
    const prl = schema.providerRequestLogs;

    const [providers, windowAgg, recentLogs, failovers24h] = await Promise.all([
      mp.listModelProviders(c.db),
      c.db
        .select({
          providerId: prl.providerId,
          requests: sql<number>`count(*)::int`,
          errors: sql<number>`count(*) filter (where ${prl.errorKind} is not null or ${prl.statusCode} is null or ${prl.statusCode} < 200 or ${prl.statusCode} >= 300)::int`,
        })
        .from(prl)
        .where(gte(prl.createdAt, win15m))
        .groupBy(prl.providerId),
      c.db
        .select({
          providerId: prl.providerId,
          statusCode: prl.statusCode,
          errorKind: prl.errorKind,
        })
        .from(prl)
        .where(gte(prl.createdAt, win24h))
        .orderBy(desc(prl.createdAt), desc(prl.id))
        .limit(500),
      c.db
        .select({ count: sql<number>`count(*)::int` })
        .from(prl)
        .where(sql`${prl.createdAt} >= ${win24h} and ${isNotNull(prl.failoverFromProviderId)}`),
    ]);

    const aggById = new Map(windowAgg.map((r) => [r.providerId, r]));
    const logsById = new Map<string, Array<{ statusCode: number | null; errorKind: string | null }>>();
    for (const l of recentLogs) {
      const bucket = logsById.get(l.providerId);
      if (!bucket) logsById.set(l.providerId, [l]);
      else if (bucket.length < 20) bucket.push(l);
    }

    return {
      generatedAt: now.toISOString(),
      totalFailovers24h: Number(failovers24h[0]?.count ?? 0),
      providers: providers.map((p) => {
        const agg = aggById.get(p.id);
        return computeProviderFailoverItem({
          providerId: p.id,
          name: p.name,
          enabled: p.enabled,
          priority: p.priority,
          lastError: p.lastError,
          lastErrorAt: p.lastErrorAt,
          lastSuccessAt: p.lastSuccessAt,
          recentRequests: Number(agg?.requests ?? 0),
          recentErrors: Number(agg?.errors ?? 0),
          consecutiveFailures: countConsecutiveFailures(logsById.get(p.id) ?? []),
          now,
        });
      }),
    };
  }),
});
