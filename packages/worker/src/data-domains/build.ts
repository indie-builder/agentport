import {
  BUILD_ABORTED_MESSAGE,
  BUILD_LOG_WRITE_FAILED_MESSAGE,
  BUILD_TIMEOUT_MESSAGE,
  decryptSecrets,
} from '@agentport/core';
import { type Database, repo } from '@agentport/db';
import * as S from '@agentport/shared';
import type { Logger } from 'pino';
import { z } from 'zod';
import { startIntervalTicker } from '../interval-ticker.js';
import { startRedisWorker } from '../queue-worker.js';

const BUILD_TIMEOUT_MS = 5 * 60_000;
const STALE_BUILDING_MS = 15 * 60_000;
const RECONCILE_MS = 5 * 60_000;
const SECRET_HINTS = [
  'password',
  'secret',
  'token',
  'credential',
  'connection_url',
  'connectionurl',
  'dsn',
  'access_key',
  'private_key',
];

const buildResSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    mdlManifest: z.string().min(1),
    log: z.string().default(''),
    logTruncated: z.boolean().default(false),
  }),
  z.object({
    ok: z.literal(false),
    log: z.string().default(''),
    logTruncated: z.boolean().default(false),
    error: z.string().default('构建失败'),
  }),
]);

function scrub(text: string, secrets: readonly string[]): string {
  return [...secrets]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .reduce((result, secret) => {
      const json = JSON.stringify(secret).slice(1, -1);
      const ascii = [...json]
        .map((c) =>
          c.charCodeAt(0) >= 0x7f ? `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}` : c,
        )
        .join('');
      const variants = new Set<string>();
      for (const b of [secret, json, ascii]) {
        variants.add(b);
        variants.add(b.replaceAll('/', '\\/'));
      }
      const replaced = [...variants]
        .filter(Boolean)
        .sort((a, b) => b.length - a.length)
        .reduce((acc, v) => acc.replaceAll(v, '******'), result);
      const pctRe = new RegExp(
        Array.from(secret, (ch) => {
          const pct = Array.from(
            new TextEncoder().encode(ch),
            (b) =>
              `%${[...b.toString(16).toUpperCase().padStart(2, '0')].map((d) => (/[0-9]/.test(d) ? d : `[${d.toLowerCase()}${d}]`)).join('')}`,
          ).join('');
          return `(?:${pct}|${S.escapeRegExp(ch)})`;
        }).join(''),
        'g',
      );
      return replaced.replace(pctRe, '******');
    }, text);
}

function sensitiveSecrets(conn: Record<string, string>): string[] {
  const secrets = new Set<string>();
  for (const [k, v] of Object.entries(conn)) {
    const name = k.toLowerCase();
    if (!SECRET_HINTS.some((h) => name.includes(h))) continue;
    secrets.add(v);
    if (
      (name === 'connection_url' || name === 'connectionurl' || name === 'dsn') &&
      URL.canParse(v)
    ) {
      const pw = new URL(v).password;
      secrets.add(pw);
      try {
        secrets.add(decodeURIComponent(pw));
      } catch {}
    }
  }
  return [...secrets].filter(Boolean).sort((a, b) => b.length - a.length);
}

async function runDataDomainBuild(
  deps: {
    db: Database;
    logger: Logger;
    wrenRuntimeUrl: string;
    secretKey: string;
    signal: AbortSignal;
  },
  { dataDomainId, versionId }: S.DataDomainBuildJob,
) {
  const ver = await repo.platform.getDataDomainVersion(deps.db, versionId);
  if (!ver || ver.dataDomainId !== dataDomainId) {
    return void deps.logger.warn(
      { dataDomainId, versionId },
      'data domain build job does not match version',
    );
  }
  const claimed = await repo.platform.claimDataDomainVersionBuild(deps.db, versionId);
  if (!claimed) return;

  let secrets: string[] = [];
  const failBuild = async (reason: string, buildLog = '', truncated = false) => {
    const text = scrub([buildLog, reason].filter(Boolean).join('\n'), secrets);
    await repo.platform
      .appendDataDomainVersionLog(deps.db, versionId, text, truncated)
      .catch(() =>
        deps.logger.warn({ dataDomainId, versionId }, 'data domain build log append failed'),
      );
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

  let connection: Record<string, string>;
  try {
    connection = await decryptSecrets(domain.connectionEncrypted, deps.secretKey);
  } catch {
    return failBuild('连接配置无法解密，请重新保存连接');
  }
  secrets = sensitiveSecrets(connection);
  if (!deps.wrenRuntimeUrl) return failBuild('wren runtime 未配置（WREN_RUNTIME_URL）');

  const timeout = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    timeout.abort();
  }, BUILD_TIMEOUT_MS);
  let [body, ok] = [undefined as unknown, false];
  try {
    const res = await fetch(`${deps.wrenRuntimeUrl.replace(/\/+$/, '')}/build`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectFiles: claimed.projectFiles,
        datasource: domain.datasource,
        connection,
      }),
      signal: AbortSignal.any([timeout.signal, deps.signal]),
    });
    ok = res.ok;
    body = await res.json();
  } catch {
    return failBuild(
      timedOut
        ? BUILD_TIMEOUT_MESSAGE
        : deps.signal.aborted
          ? BUILD_ABORTED_MESSAGE
          : 'wren runtime 请求失败',
    );
  } finally {
    clearTimeout(timer);
  }

  const parsed = buildResSchema.safeParse(body);
  if (!parsed.success || (!ok && parsed.data.ok)) return failBuild('wren runtime 响应异常');
  if (!parsed.data.ok)
    return failBuild(parsed.data.error, parsed.data.log, parsed.data.logTruncated);

  try {
    await repo.platform.appendDataDomainVersionLog(
      deps.db,
      versionId,
      scrub(parsed.data.log, secrets),
      parsed.data.logTruncated,
    );
  } catch {
    return failBuild(BUILD_LOG_WRITE_FAILED_MESSAGE);
  }
  try {
    await repo.platform.completeDataDomainVersionBuild(deps.db, versionId, parsed.data.mdlManifest);
  } catch {
    await failBuild('构建结果写入失败');
  }
}

export const startDataDomainBuildWorker = (config: {
  db: Database;
  logger: Logger;
  redisUrl: string;
  wrenRuntimeUrl: string;
  secretKey: string;
}) =>
  startRedisWorker<S.DataDomainBuildJob>({
    queue: S.DATA_DOMAIN_BUILDS_QUEUE,
    redisUrl: config.redisUrl,
    logger: config.logger,
    failureMessage: 'data domain build job failed',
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
        for (const v of await repo.platform.listStaleBuildingDataDomainVersions(
          input.db,
          olderThan,
        )) {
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
      })().catch(() => input.logger.error('data domain build reconcile failed')),
    RECONCILE_MS,
  );
