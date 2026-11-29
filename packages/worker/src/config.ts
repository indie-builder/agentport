import { isAbsolute, resolve } from 'node:path';
import { createServiceLogger } from '@agentport/core/logger';
import {
  commonEnvSchema,
  DEFAULT_SANDBOX_API_URL,
  DEFAULT_SANDBOX_MAX_FIELD_BYTES,
  parseEnv,
  RETENTION_DEFAULTS,
  serviceEnvShape,
} from '@agentport/shared';
import { z } from 'zod';

const repoRoot = Bun.fileURLToPath(new URL('../../../', import.meta.url));
const fromRepoRoot = (path: string) => (isAbsolute(path) ? path : resolve(repoRoot, path));
const { NODE_ENV, LOG_LEVEL, REDIS_URL } = commonEnvSchema.shape;
const optionalModelEnv = z
  .string()
  .optional()
  .transform((value) => value?.trim() || undefined);
const intPos = () => z.coerce.number().int().positive();

const envSchema = z
  .object({
    NODE_ENV,
    LOG_LEVEL,
    DATABASE_URL: serviceEnvShape.DATABASE_URL,
    DB_POOL_MAX: serviceEnvShape.DB_POOL_MAX,
    REDIS_URL,
    WORKSPACES_DIR: serviceEnvShape.WORKSPACES_DIR,
    HOST_WORKSPACES_DIR: z.string().min(1).optional(),
    SANDBOX_IMAGE: serviceEnvShape.SANDBOX_IMAGE,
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
    SANDBOX_PIDS: intPos().default(128),
    SANDBOX_IDLE_TIMEOUT_MS: intPos().default(300_000),
    SANDBOX_MAX_ACTIVE: intPos().default(6),
    AGENT_MAX_CONCURRENT: intPos().default(2),
    RETAIN_RUN_DAYS: intPos().default(RETENTION_DEFAULTS.runDays),
    RETAIN_MESSAGE_DAYS: intPos().default(RETENTION_DEFAULTS.messageDays),
    RETAIN_AGENT_VERSIONS: intPos().default(RETENTION_DEFAULTS.agentVersions),
    AGENT_TIMEOUT_MS: intPos().default(600_000),
    SCHEDULE_RECONCILE_MS: intPos().default(5 * 60_000),
    SANDBOX_MAX_FIELD_BYTES: intPos()
      .max(
        DEFAULT_SANDBOX_MAX_FIELD_BYTES,
        'SANDBOX_MAX_FIELD_BYTES 不能超过 1MiB：JSON 转义后要落在宿主 8MiB 单行上限内',
      )
      .default(DEFAULT_SANDBOX_MAX_FIELD_BYTES),
    SANDBOX_API_URL: z.string().min(1).default(DEFAULT_SANDBOX_API_URL),
    APP_SECRET_KEY: serviceEnvShape.APP_SECRET_KEY,
    ANTHROPIC_API_KEY: z.string().optional(),
    ANTHROPIC_AUTH_TOKEN: z.string().optional(),
    ANTHROPIC_BASE_URL: serviceEnvShape.ANTHROPIC_BASE_URL,
    MODEL_PROXY_PORT: intPos().default(3426),
    MODEL_PROVIDER_PRIVATE_HOST_ALLOWLIST: serviceEnvShape.MODEL_PROVIDER_PRIVATE_HOST_ALLOWLIST,
    DOCLING_URL: z.preprocess(
      (value) => (value === '' ? undefined : value),
      z.string().url().optional(),
    ),
    DOCLING_TOKEN: z.string().optional(),
    WREN_RUNTIME_URL: serviceEnvShape.WREN_RUNTIME_URL,
    KNOWLEDGE_DIR: serviceEnvShape.KNOWLEDGE_DIR,
    KNOWLEDGE_WIKI_MODEL: z.string().optional(),
    KNOWLEDGE_SUMMARY_MODEL: optionalModelEnv,
    EVAL_JUDGE_MODEL: optionalModelEnv,
    DATA_DOMAIN_ENRICH_MODEL: z.string().optional(),
    KNOWLEDGE_PRIVATE_HOST_ALLOWLIST: serviceEnvShape.KNOWLEDGE_PRIVATE_HOST_ALLOWLIST,
    WEBHOOK_PRIVATE_HOST_ALLOWLIST: serviceEnvShape.WEBHOOK_PRIVATE_HOST_ALLOWLIST,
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
  const config = parseEnv(envSchema, env);
  return {
    ...config,
    WORKSPACES_DIR: fromRepoRoot(config.WORKSPACES_DIR),
    ...(config.HOST_WORKSPACES_DIR === undefined
      ? {}
      : { HOST_WORKSPACES_DIR: fromRepoRoot(config.HOST_WORKSPACES_DIR) }),
    KNOWLEDGE_DIR: fromRepoRoot(config.KNOWLEDGE_DIR),
  };
}

const { version }: { version: string } = await Bun.file(
  new URL('../../../package.json', import.meta.url),
).json();

export function createWorkerLogger(config: Pick<Config, 'NODE_ENV' | 'LOG_LEVEL'>) {
  return createServiceLogger({
    service: 'worker',
    env: config.NODE_ENV,
    version,
    level: config.LOG_LEVEL,
  });
}
