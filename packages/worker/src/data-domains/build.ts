import { BUILD_ABORTED_MESSAGE, BUILD_LOG_WRITE_FAILED_MESSAGE, BUILD_TIMEOUT_MESSAGE } from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import { type Database, repo } from '@agentport/db';
import * as S from '@agentport/shared';
import { z } from 'zod';

import type { OnDemandContainerController } from '../infra/on-demand-containers.js';
import { startIntervalTicker } from '../interval-ticker.js';
import { LONG_JOB_LOCK_OPTIONS, startRedisWorker } from '../queue-worker.js';

const [BUILD_TIMEOUT_MS, STALE_BUILDING_MS, RECONCILE_MS] = [5 * 60_000, 15 * 60_000, 5 * 60_000];
const logFields = { log: z.string().default(''), logTruncated: z.boolean().default(false) };
const buildResSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), mdlManifest: z.string().min(1), ...logFields }),
  z.object({ ok: z.literal(false), error: z.string().default('构建失败'), ...logFields }),
]);

export type WrenBuildResult = z.infer<typeof buildResSchema>;
const emptyFail = (error: string): WrenBuildResult => ({ ok: false, error, log: '', logTruncated: false });

type ContainerLease = Pick<OnDemandContainerController, 'withContainer'>;
let wrenContainer: ContainerLease | undefined;

export function configureWrenContainer(controller: ContainerLease | undefined): void {
  wrenContainer = controller;
}

export async function requestWrenBuild(input: {
  wrenRuntimeUrl: string;
  projectFiles: Record<string, string>;
  datasource: string;
  signal: AbortSignal;
  timeoutMs?: number;
}): Promise<WrenBuildResult> {
  if (!input.wrenRuntimeUrl) return emptyFail('wren runtime 未配置（WREN_RUNTIME_URL）');
  const timeout = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    timeout.abort();
  }, input.timeoutMs ?? BUILD_TIMEOUT_MS);

  const reqSignal = AbortSignal.any([timeout.signal, input.signal]);
  const doFetch = async () => {
    const res = await fetch(`${input.wrenRuntimeUrl.replace(/\/+$/, '')}/build`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectFiles: input.projectFiles, datasource: input.datasource }),
      signal: reqSignal,
    });
    return [res.status, res.ok, await res.text()] as const;
  };
  let [resStatus, resOk, rawText] = [0, false, ''];
  try {
    [resStatus, resOk, rawText] = wrenContainer
      ? await wrenContainer.withContainer(doFetch, reqSignal)
      : await doFetch();
  } catch {
    return emptyFail(
      timedOut ? BUILD_TIMEOUT_MESSAGE : input.signal.aborted ? BUILD_ABORTED_MESSAGE : 'wren runtime 请求失败',
    );
  } finally {
    clearTimeout(timer);
  }

  const parsed = rawText ? S.parseJsonAs(rawText, buildResSchema) : null;
  if (!resOk) return parsed && !parsed.ok ? parsed : emptyFail(`wren runtime 返回 HTTP ${resStatus}`);
  return parsed ?? emptyFail('wren runtime 响应异常');
}

async function runDataDomainBuild(
  deps: { db: Database; logger: Logger; wrenRuntimeUrl: string; signal: AbortSignal },
  { dataDomainId, versionId }: S.DataDomainBuildJob,
) {
  const ver = await repo.platform.getDataDomainVersion(deps.db, versionId);
  if (!ver || ver.dataDomainId !== dataDomainId) {
    deps.logger.warn({ dataDomainId, versionId }, 'data domain build job does not match version');
    return;
  }
  const claimed = await repo.platform.claimDataDomainVersionBuild(deps.db, versionId);
  if (!claimed) return;

  const failBuild = async (reason: string, buildLog = '', truncated = false) => {
    const text = [buildLog, reason].filter(Boolean).join('\n');
    await repo.platform
      .appendDataDomainVersionLog(deps.db, versionId, text, truncated)
      .catch(() => deps.logger.warn({ dataDomainId, versionId }, 'data domain build log append failed'));
    await repo.platform.failDataDomainVersionBuild(deps.db, versionId, 'building');
    deps.logger.warn({ dataDomainId, versionId }, 'data domain build failed');
  };

  let domain: Awaited<ReturnType<typeof repo.platform.getDataDomain>>;
  try {
    domain = await repo.platform.getDataDomain(deps.db, claimed.dataDomainId);
  } catch {
    return failBuild('数据域读取失败');
  }
  if (!domain) return failBuild('数据域不存在，可能已被删除');

  const built = await requestWrenBuild({
    wrenRuntimeUrl: deps.wrenRuntimeUrl,
    projectFiles: claimed.projectFiles,
    datasource: domain.datasource,
    signal: deps.signal,
  });
  if (!built.ok) return failBuild(built.error, built.log, built.logTruncated);

  try {
    await repo.platform.appendDataDomainVersionLog(deps.db, versionId, built.log, built.logTruncated);
  } catch {
    return failBuild(BUILD_LOG_WRITE_FAILED_MESSAGE);
  }
  try {
    if (!(await repo.platform.completeDataDomainVersionBuild(deps.db, versionId, built.mdlManifest))) {
      deps.logger.warn(
        { dataDomainId, versionId },
        'data domain build completion skipped because version is no longer building',
      );
    }
  } catch {
    await failBuild('构建结果写入失败');
  }
}

export const startDataDomainBuildWorker = (config: {
  db: Database;
  logger: Logger;
  redisUrl: string;
  wrenRuntimeUrl: string;
}) =>
  startRedisWorker<S.DataDomainBuildJob>({
    queue: S.DATA_DOMAIN_BUILDS_QUEUE,
    redisUrl: config.redisUrl,
    logger: config.logger,
    failureMessage: 'data domain build job failed',
    ...LONG_JOB_LOCK_OPTIONS,
    processor: (signal) => (job) => {
      const parsed = S.dataDomainBuildJobSchema.safeParse(job.data);
      if (!parsed.success) throw new Error('invalid data domain build payload');
      return runDataDomainBuild({ ...config, signal }, parsed.data);
    },
  });

export const startDataDomainBuildReconciler = (input: { db: Database; logger: Logger }) =>
  startIntervalTicker(
    () =>
      (async () => {
        const olderThan = new Date(Date.now() - STALE_BUILDING_MS);
        for (const v of await repo.platform.listStaleBuildingDataDomainVersions(input.db, olderThan)) {
          const failed = await repo.platform.failStaleDataDomainVersionBuild(
            input.db,
            v.id,
            olderThan,
            '构建中断或超时',
          );
          if (failed) {
            input.logger.warn(
              { dataDomainId: failed.dataDomainId, versionId: failed.id },
              'stale data domain build reconciled as failed',
            );
          }
        }
      })().catch((err: unknown) => input.logger.error({ err }, 'data domain build reconcile failed')),
    RECONCILE_MS,
  );
