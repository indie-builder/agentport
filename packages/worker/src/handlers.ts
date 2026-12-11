import { rm } from 'node:fs/promises';

import * as core from '@agentport/core';
import { logEvent, type Logger } from '@agentport/core/logger';
import { type Database, idSuffix, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import type { Job } from 'bullmq';
import { asc, eq } from 'drizzle-orm';

import { type Config, toDockerHostUrl } from './config.js';
import type { ModelProxy } from './model-proxy.js';
import { finalizeRun } from './run-finish.js';
import type { RunAccessDenial } from './runs/run-access.js';
import { SandboxCleanupError } from './sandbox/docker.js';
import { runWorkspaceDir } from './session-workspace.js';

const toDate = (v: string | null | undefined) => (v == null ? null : new Date(v));

export function applyAgentDef(d: S.AgentDefinition): typeof schema.agents.$inferSelect {
  const { systemPrompt: systemPromptMd, pluginBindings: _p, ...a } = d.agent;
  return {
    ...a,
    systemPromptMd,
    visibility: a.visibility ?? 'private',
    tags: a.tags ?? [],
    publishedVersion: a.publishedVersion ?? null,
    effort: a.effort ?? null,
    publishedAt: toDate(a.publishedAt),
    archivedAt: toDate(a.archivedAt),
    deletedAt: toDate(a.deletedAt),
    createdAt: new Date(a.createdAt),
    updatedAt: new Date(a.updatedAt),
    maxBudgetUsd: String(a.maxBudgetUsd),
    monthlyBudgetUsd: a.monthlyBudgetUsd === null ? null : String(a.monthlyBudgetUsd),
    budgetAlertRatio: String(a.budgetAlertRatio),
    memoryPolicy: d.memoryPolicy,
    hooksEnabled: d.hooks.enabled,
    hooksConfig: d.hooks.config,
  };
}

export async function loadChildren(db: Database, agentId: string, def: S.AgentDefinition | null) {
  const [AG, A] = [schema.agents, repo.agents];
  const q = db.select({ id: AG.id, publishedVersion: AG.publishedVersion }).from(AG);
  const refs = def ? def.resources.subAgents : await q.where(eq(AG.parentId, agentId)).orderBy(asc(AG.id));
  const ids = refs.map((c) => c.id);
  const live = def ? new Map((await A.getAgentsByIds(db, ids)).map((r) => [r.id, r])) : null;
  const active = refs.filter(({ id }) => !live || live.get(id)?.enabled);
  const rows = await Promise.all(
    active.map(async ({ id, publishedVersion: pv }) => {
      const ver = pv === null ? null : await A.getAgentVersion(db, id, pv);
      if (pv !== null && !ver) throw new Error(`agent ${id} version ${pv} not found`);
      if (ver?.definition) return { row: { ...applyAgentDef(ver.definition), enabled: true }, def: ver.definition };
      const row = live?.get(id) ?? (await A.getAgent(db, id));
      if (!row) throw new Error(`agent ${id} not found`);
      return { row, def: null };
    }),
  );
  return live ? rows : rows.filter(({ row }) => row.enabled);
}

export async function resolveAgentVersionSnapshot(
  db: Database,
  run: { agentId: string; agentVersion: number | null; definitionSnapshot: S.AgentDefinition | null },
  opts: { requireVersion?: boolean; logger?: Logger } = {},
): Promise<S.AgentDefinition | null> {
  if (run.definitionSnapshot !== null) return run.definitionSnapshot;
  if (run.agentVersion === null) return null;
  const ver = await repo.agents.getAgentVersion(db, run.agentId, run.agentVersion);
  if (!ver) {
    if (opts.requireVersion) throw new Error(`agent ${run.agentId} version ${run.agentVersion} not found`);
    return null;
  }
  if (ver.definition === null)
    opts.logger?.warn({ agentVersion: run.agentVersion }, 'legacy agent version has no definition snapshot');
  return ver.definition;
}

export function buildSandboxEnv(cfg: Config, proxy: ModelProxy, apiUrl: string, runId: string, sessionToken?: string) {
  const token = sessionToken ?? proxy.issueToken(runId);
  const env: Record<string, string> = {
    ...S.SANDBOX_RUNTIME_ENV,
    SANDBOX_API_URL: apiUrl,
    CLAUDE_CONFIG_DIR: S.CONFIG_CONTAINER_DIR,
    ANTHROPIC_BASE_URL: proxy.url,
    ANTHROPIC_AUTH_TOKEN: token,
    ANTHROPIC_API_KEY: '',
  };
  if (cfg.SANDBOX_EGRESS === 'proxy') {
    for (const k of ['HTTPS_PROXY', 'HTTP_PROXY'] as const) if (cfg[k]) env[k] = toDockerHostUrl(cfg[k]);
    const noProxy = cfg.NO_PROXY ?? cfg.no_proxy;
    if (noProxy) env.NO_PROXY = noProxy;
  }
  return env;
}

export const cleanupSandboxIdOf = (e: unknown) => {
  const c = e instanceof core.RunFailure ? e.cause : e;
  return c instanceof SandboxCleanupError ? c.sandboxId : undefined;
};

export async function denyQueuedRun(db: Database, logger: Logger, runId: string, denial: RunAccessDenial) {
  const event = { type: 'run_finished' as const, status: 'failed' as const, error: denial.message };
  const audit = { action: 'agent.run.denied', status: 'error' as const, dedupeKey: `aud_denied_${idSuffix(runId)}` };
  const values = { error: denial.message, errorKind: 'agent' as const };
  if (!(await finalizeRun({ db, logger, runId, fromStatus: 'queued', event, values, audit })))
    logger.info({ runId }, 'run no longer queued, access denial skipped');
}

export async function onRunJobFailed(db: Database, logger: Logger, wsDir: string, job: Job | undefined, err: Error) {
  const data = job ? S.agentRunJobSchema.safeParse(job.data).data : undefined;
  const final = !!job && job.attemptsMade >= (job.opts.attempts ?? 1);
  const req = data?.requestId ? { requestId: data.requestId } : {};
  if (data && job && final) {
    const f = {
      runId: data.runId,
      attemptsMade: job.attemptsMade,
      ...(core.isAppError(err) ? { code: err.code } : {}),
    };
    logEvent(logger, 'run failed', f, 'error', { err, ...req });
  } else logger.error(data ? { runId: data.runId, ...req, err } : { jobId: job?.id, err }, 'job failed');
  if (!final || !data) return;
  try {
    const slug = await repo.agents.findAgentSlug(db, data.agentId);
    if (slug) await rm(runWorkspaceDir(wsDir, slug, data.runId), { recursive: true, force: true });
  } catch (cleanupErr) {
    logger.warn({ err: cleanupErr, runId: data.runId }, 'workspace cleanup failed');
  }
}
