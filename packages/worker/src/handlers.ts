import { rm } from 'node:fs/promises';
import * as core from '@agentport/core';
import { logEvent } from '@agentport/core/logger';
import { type Database, idSuffix, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import type { Job } from 'bullmq';
import { asc, eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import { type Config, toDockerHostUrl } from './config.js';
import type { ModelProxy } from './model-proxy.js';
import { finalizeRun } from './run-finish.js';
import type { RunAccessDenial } from './runs/run-access.js';
import { SandboxCleanupError } from './sandbox/docker.js';
import { runWorkspaceDir } from './session-workspace.js';

type AgentRow = typeof schema.agents.$inferSelect;
const toDate = (v: string | null | undefined) => (v == null ? null : new Date(v));

export function applyAgentDef(d: S.AgentDefinition): AgentRow {
  const { systemPrompt, pluginBindings: _p, ...a } = d.agent;
  return {
    ...a,
    visibility: a.visibility ?? 'private',
    tags: a.tags ?? [],
    publishedVersion: a.publishedVersion ?? null,
    publishedAt: toDate(a.publishedAt),
    archivedAt: toDate(a.archivedAt),
    deletedAt: toDate(a.deletedAt),
    createdAt: new Date(a.createdAt),
    updatedAt: new Date(a.updatedAt),
    systemPromptMd: systemPrompt,
    effort: a.effort ?? null,
    maxBudgetUsd: String(a.maxBudgetUsd),
    monthlyBudgetUsd: a.monthlyBudgetUsd === null ? null : String(a.monthlyBudgetUsd),
    budgetAlertRatio: String(a.budgetAlertRatio),
    memoryPolicy: d.memoryPolicy,
    hooksEnabled: d.hooks.enabled,
    hooksConfig: d.hooks.config,
  };
}

export async function loadChildren(db: Database, agentId: string, def: S.AgentDefinition | null) {
  const AG = schema.agents;
  const refs = def
    ? def.resources.subAgents
    : await db
        .select({ id: AG.id, publishedVersion: AG.publishedVersion })
        .from(AG)
        .where(eq(AG.parentId, agentId))
        .orderBy(asc(AG.id));
  const liveById = def
    ? new Map(
        (
          await repo.agents.getAgentsByIds(
            db,
            refs.map((c) => c.id),
          )
        ).map((r) => [r.id, r]),
      )
    : null;
  const rows = await Promise.all(
    refs
      .filter(({ id }) => !liveById || liveById.get(id)?.enabled)
      .map(async ({ id, publishedVersion }) => {
        const ver =
          publishedVersion === null
            ? null
            : await repo.agents.getAgentVersion(db, id, publishedVersion);
        if (publishedVersion !== null && !ver)
          throw new Error(`agent ${id} version ${publishedVersion} not found`);
        if (ver?.definition)
          return { row: { ...applyAgentDef(ver.definition), enabled: true }, def: ver.definition };
        const row = liveById?.get(id) ?? (await repo.agents.getAgent(db, id));
        if (!row) throw new Error(`agent ${id} not found`);
        return { row, def: null };
      }),
  );
  return liveById ? rows : rows.filter(({ row }) => row.enabled);
}

export async function resolveAgentVersionSnapshot(
  db: Database,
  run: {
    agentId: string;
    agentVersion: number | null;
    definitionSnapshot: S.AgentDefinition | null;
  },
  options: { requireVersion?: boolean; logger?: Logger } = {},
): Promise<S.AgentDefinition | null> {
  if (run.definitionSnapshot !== null) return run.definitionSnapshot;
  if (run.agentVersion === null) return null;
  const ver = await repo.agents.getAgentVersion(db, run.agentId, run.agentVersion);
  if (!ver) {
    if (options.requireVersion)
      throw new Error(`agent ${run.agentId} version ${run.agentVersion} not found`);
    return null;
  }
  if (ver.definition === null) {
    options.logger?.warn(
      { agentVersion: run.agentVersion },
      'legacy agent version has no definition snapshot',
    );
  }
  return ver.definition;
}

export function createSandboxEnvFactory(
  config: Pick<Config, 'SANDBOX_EGRESS' | 'HTTPS_PROXY' | 'HTTP_PROXY' | 'NO_PROXY' | 'no_proxy'>,
  modelProxy: Pick<ModelProxy, 'url' | 'issueToken'>,
) {
  return (apiUrl: string, runId: string): Record<string, string> => {
    const env: Record<string, string> = {
      SANDBOX_API_URL: apiUrl,
      CLAUDE_CONFIG_DIR: S.CONFIG_CONTAINER_DIR,
      ANTHROPIC_BASE_URL: modelProxy.url,
      ANTHROPIC_AUTH_TOKEN: modelProxy.issueToken(runId),
      ANTHROPIC_API_KEY: '',
    };
    if (config.SANDBOX_EGRESS === 'proxy') {
      for (const k of ['HTTPS_PROXY', 'HTTP_PROXY'] as const)
        if (config[k]) env[k] = toDockerHostUrl(config[k]);
      const noProxy = config.NO_PROXY ?? config.no_proxy;
      if (noProxy) env.NO_PROXY = noProxy;
    }
    return env;
  };
}

export function cleanupSandboxIdOf(err: unknown): string | undefined {
  if (err instanceof SandboxCleanupError) return err.sandboxId;
  return err instanceof core.RunFailure && err.cause instanceof SandboxCleanupError
    ? err.cause.sandboxId
    : undefined;
}

export async function denyQueuedRun(
  db: Database,
  logger: Logger,
  runId: string,
  denial: RunAccessDenial,
) {
  const won = await finalizeRun({
    db,
    logger,
    runId,
    fromStatus: 'queued',
    event: { type: 'run_finished', status: 'failed', error: denial.message },
    values: { error: denial.message, errorKind: 'agent' },
    audit: {
      action: 'agent.run.denied',
      status: 'error',
      dedupeKey: `aud_denied_${idSuffix(runId)}`,
    },
  });
  if (!won) logger.info({ runId }, 'run no longer queued, access denial skipped');
}

export async function onRunJobFailed(
  db: Database,
  logger: Logger,
  workspacesDir: string,
  job: Job | undefined,
  err: Error,
) {
  const parsed = job ? S.agentRunJobSchema.safeParse(job.data) : null;
  const final = job !== undefined && job.attemptsMade >= (job.opts.attempts ?? 1);
  const req = parsed?.success && parsed.data.requestId ? { requestId: parsed.data.requestId } : {};
  if (parsed?.success && job && final) {
    const fields = {
      runId: parsed.data.runId,
      attemptsMade: job.attemptsMade,
      ...(core.isAppError(err) ? { code: err.code } : {}),
    };
    logEvent(logger, 'run failed', fields, 'error', { err, ...req });
  } else {
    logger.error(
      parsed?.success ? { runId: parsed.data.runId, ...req, err } : { jobId: job?.id, err },
      'job failed',
    );
  }
  if (!final || !parsed?.success) return;
  const { runId, agentId } = parsed.data;
  try {
    const slug = await repo.agents.findAgentSlug(db, agentId);
    if (slug)
      await rm(runWorkspaceDir(workspacesDir, slug, runId), { recursive: true, force: true });
  } catch (cleanupErr) {
    logger.warn({ err: cleanupErr, runId }, 'workspace cleanup failed');
  }
}
