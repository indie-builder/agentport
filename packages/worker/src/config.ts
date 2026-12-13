import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

import { ANTHROPIC_DEFAULT_BASE_URL } from '@agentport/core';
import { createServiceLogger, type Logger } from '@agentport/core/logger';
import * as S from '@agentport/shared';
import { z } from 'zod';

const repoRoot = Bun.fileURLToPath(new URL('../../../', import.meta.url));
const fromRoot = (p: string) => (isAbsolute(p) ? p : resolve(repoRoot, p));
const posInt = (d: number) => z.coerce.number().int().positive().default(d);
const envBool = (d: boolean) =>
  z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.stringbool({ truthy: ['true', '1'], falsy: ['false', '0'] }).default(d),
  );
const nonEmpty = (d: string) =>
  z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), z.string().trim().min(1).default(d));
const optModel = z
  .string()
  .optional()
  .transform((v) => v?.trim() || undefined);
const { NODE_ENV, LOG_LEVEL, REDIS_URL } = S.commonEnvSchema.shape;
const s = S.serviceEnvShape;

const envSchema = z
  .object({
    NODE_ENV,
    LOG_LEVEL,
    REDIS_URL,
    DATABASE_URL: s.DATABASE_URL,
    DB_POOL_MAX: s.DB_POOL_MAX,
    WORKSPACES_DIR: s.WORKSPACES_DIR,
    HOST_WORKSPACES_DIR: z.string().min(1).optional(),
    SANDBOX_IMAGE: s.SANDBOX_IMAGE,
    SANDBOX_EGRESS: z.enum(['open', 'none', 'proxy']).default('open'),
    HTTPS_PROXY: z.string().optional(),
    HTTP_PROXY: z.string().optional(),
    NO_PROXY: z.string().optional(),
    no_proxy: z.string().optional(),
    SANDBOX_MEMORY: z
      .string()
      .regex(/^[1-9]\d*[bkmg]?$/i, 'expected a docker memory value such as 1g')
      .default('1g'),
    SANDBOX_CPUS: z.coerce.number().positive().default(1),
    SANDBOX_PIDS: posInt(128),
    SANDBOX_IDLE_TIMEOUT_MS: posInt(90_000),
    SANDBOX_WARM_RUNNER_TTL_MS: z.coerce.number().int().min(0).default(15_000),
    SANDBOX_MAX_WARM_SHELLS: z.coerce.number().int().min(0).default(2),
    SANDBOX_MAX_ACTIVE: posInt(6),
    AGENT_MAX_CONCURRENT: posInt(2),
    ONE_SHOT_MAX_CONCURRENT: posInt(1),
    RETAIN_RUN_DAYS: posInt(S.RETENTION_DEFAULTS.runDays),
    RETAIN_MESSAGE_DAYS: posInt(S.RETENTION_DEFAULTS.messageDays),
    RETAIN_AGENT_VERSIONS: posInt(S.RETENTION_DEFAULTS.agentVersions),
    AGENT_TIMEOUT_MS: posInt(600_000),
    SCHEDULE_RECONCILE_MS: posInt(5 * 60_000),
    SANDBOX_MAX_FIELD_BYTES: z.coerce
      .number()
      .int()
      .positive()
      .max(
        S.DEFAULT_SANDBOX_MAX_FIELD_BYTES,
        'SANDBOX_MAX_FIELD_BYTES 不能超过 1MiB：JSON 转义后要落在宿主 8MiB 单行上限内',
      )
      .default(S.DEFAULT_SANDBOX_MAX_FIELD_BYTES),
    SANDBOX_API_URL: z.string().min(1).default(S.DEFAULT_SANDBOX_API_URL),
    APP_SECRET_KEY: s.APP_SECRET_KEY,
    ANTHROPIC_API_KEY: z.string().optional(),
    ANTHROPIC_AUTH_TOKEN: z.string().optional(),
    ANTHROPIC_BASE_URL: s.ANTHROPIC_BASE_URL,
    MODEL_PROXY_PORT: posInt(3426),
    MODEL_PROVIDER_PRIVATE_HOST_ALLOWLIST: s.MODEL_PROVIDER_PRIVATE_HOST_ALLOWLIST,
    DOCLING_URL: z.preprocess((v) => (v === '' ? undefined : v), z.string().url().optional()),
    DOCLING_TOKEN: z.string().optional(),
    DOCLING_MAX_CONCURRENT: posInt(1),
    DOCLING_SCALE_TO_ZERO: envBool(false),
    DOCLING_CONTAINER_NAME: nonEmpty('agentport-docling-1'),
    DOCLING_IDLE_STOP_MS: posInt(60_000),
    WREN_RUNTIME_URL: s.WREN_RUNTIME_URL,
    WREN_SCALE_TO_ZERO: envBool(false),
    WREN_CONTAINER_NAME: nonEmpty('agentport-wren-runtime-1'),
    WREN_IDLE_STOP_MS: posInt(120_000),
    KNOWLEDGE_DIR: s.KNOWLEDGE_DIR,
    KNOWLEDGE_WIKI_MODEL: z.string().optional(),
    KNOWLEDGE_SUMMARY_MODEL: optModel,
    EVAL_JUDGE_MODEL: optModel,
    DATA_DOMAIN_ENRICH_MODEL: optModel,
    KNOWLEDGE_PRIVATE_HOST_ALLOWLIST: s.KNOWLEDGE_PRIVATE_HOST_ALLOWLIST,
    WEBHOOK_PRIVATE_HOST_ALLOWLIST: s.WEBHOOK_PRIVATE_HOST_ALLOWLIST,
  })
  .superRefine((env, ctx) => {
    if (env.SANDBOX_EGRESS === 'proxy' && !env.HTTPS_PROXY && !env.HTTP_PROXY) {
      ctx.addIssue({
        code: 'custom',
        path: ['SANDBOX_EGRESS'],
        message:
          'SANDBOX_EGRESS=proxy 需要 HTTPS_PROXY 或 HTTP_PROXY；要么设置代理，要么显式设 SANDBOX_EGRESS=open（open 不隔离出站，容器可直连外网）',
      });
    }
  });

export type Config = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const c = S.parseEnv(envSchema, env);
  return {
    ...c,
    WORKSPACES_DIR: fromRoot(c.WORKSPACES_DIR),
    ...(c.HOST_WORKSPACES_DIR === undefined ? {} : { HOST_WORKSPACES_DIR: fromRoot(c.HOST_WORKSPACES_DIR) }),
    KNOWLEDGE_DIR: fromRoot(c.KNOWLEDGE_DIR),
  };
}

const { version }: { version: string } = await Bun.file(new URL('../../../package.json', import.meta.url)).json();
export const createWorkerLogger = (c: Pick<Config, 'LOG_LEVEL' | 'NODE_ENV'>): Logger =>
  createServiceLogger({ service: 'worker', env: c.NODE_ENV, version, level: c.LOG_LEVEL });
export const toDockerHostUrl = (v: string) =>
  v.replace(/\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0)(?=[:/]|$)/, '//host.docker.internal');
export const modelProxyUpstream = (base: string | undefined, inContainer = existsSync('/.dockerenv')) => {
  const v = base ?? ANTHROPIC_DEFAULT_BASE_URL;
  return inContainer ? toDockerHostUrl(v) : v;
};

export const dockerClientEnv = (): { DOCKER_HOST?: string | undefined; DOCKER_CONTEXT?: string | undefined } => ({
  DOCKER_HOST: process.env.DOCKER_HOST,
  DOCKER_CONTEXT: process.env.DOCKER_CONTEXT,
});

export function sdkEnv(cwd: string, baseUrl: string | undefined): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: cwd,
    CLAUDE_CONFIG_DIR: cwd,
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
  for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'] as const) if (process.env[k]) env[k] = process.env[k];
  if (baseUrl) env.ANTHROPIC_BASE_URL = modelProxyUpstream(baseUrl);
  return env;
}
