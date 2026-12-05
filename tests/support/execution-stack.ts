import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

export const DATA_DOMAIN_TOOL_MARKER = 'E2E-DD-TOOL';
export const DATA_DOMAIN_SQL = 'select * from employees order by id';
export const OUTPUT_WRITE_MARKER = 'E2E-OUTPUT-WRITE';
export const FEEDBACK_BAD_MARKER = 'E2E-FEEDBACK-BAD';
export const FEEDBACK_GOOD_MARKER = 'E2E-FEEDBACK-GOOD';

const str = (o: unknown, k: string) => {
  assert(typeof o === 'object' && o !== null, '隔离契约必须是对象');
  const v: unknown = Reflect.get(o, k);
  assert(typeof v === 'string' && v.length > 0, `隔离契约缺少 ${k}`);
  return v;
};
const optStr = (o: unknown, k: string) => {
  if (typeof o !== 'object' || o === null) return undefined;
  const v: unknown = Reflect.get(o, k);
  if (v === undefined) return undefined;
  assert(typeof v === 'string' && v.length > 0, `隔离契约缺少合法的 ${k}`);
  return v;
};
const pid = (o: unknown, k: string) => {
  assert(typeof o === 'object' && o !== null);
  const v: unknown = Reflect.get(o, k);
  assert(typeof v === 'number' && Number.isSafeInteger(v) && v > 0);
  return v;
};

export function parseExecutionContract(o: unknown) {
  assert.equal(str(o, 'kind'), 'e2e-channel-execution');
  const wrenRuntimeUrl = optStr(o, 'wrenRuntimeUrl');
  const duckdbDir = optStr(o, 'duckdbDir');
  const c = {
    kind: 'e2e-channel-execution',
    appUrl: str(o, 'appUrl'),
    databaseUrl: str(o, 'databaseUrl'),
    databaseName: str(o, 'databaseName'),
    redisUrl: str(o, 'redisUrl'),
    redisContainerId: str(o, 'redisContainerId'),
    fakeModelUrl: str(o, 'fakeModelUrl'),
    sandboxImage: str(o, 'sandboxImage'),
    ownerPid: pid(o, 'ownerPid'),
    workerPid: pid(o, 'workerPid'),
    token: str(o, 'token'),
    ...(wrenRuntimeUrl === undefined ? {} : { wrenRuntimeUrl }),
    ...(duckdbDir === undefined ? {} : { duckdbDir }),
  };
  assert.match(c.databaseName, /^e2e_channel_[a-f0-9]{16}$/);
  assert.match(c.redisContainerId, /^[a-f0-9]{64}$/);
  assert(c.token.length >= 32);
  return c;
}

export async function requireExecutionStack() {
  const path = process.env.E2E_EXECUTION_CONTRACT;
  if (!path) {
    throw new Error(
      '拒绝执行：缺少独享数据库、Redis 与受控假模型契约；使用 E2E_CHANNEL_MODE=execution bun scripts/e2e-channel.ts',
    );
  }
  const c = parseExecutionContract(JSON.parse(readFileSync(path, 'utf8')));
  for (const [k, v] of [
    ['E2E_APP_URL', c.appUrl],
    ['E2E_DATABASE_URL', c.databaseUrl],
    ['E2E_REDIS_URL', c.redisUrl],
    ['E2E_FAKE_MODEL_URL', c.fakeModelUrl],
  ] as const) {
    if (process.env[k] !== v) throw new Error(`拒绝执行：${k} 与隔离入口契约不符`);
  }
  if (new URL(c.databaseUrl).pathname !== `/${c.databaseName}`) {
    throw new Error('拒绝执行：数据库身份与隔离入口契约不符');
  }
  process.kill(c.ownerPid, 0);
  process.kill(c.workerPid, 0);
  const r = await fetch(`${c.fakeModelUrl}/__e2e_execution`, {
    headers: { authorization: `Bearer ${c.token}` },
    signal: AbortSignal.timeout(5_000),
  });
  if (!r.ok || JSON.stringify(parseExecutionContract(await r.json())) !== JSON.stringify(c)) {
    throw new Error('拒绝执行：受控假模型与隔离入口的实时契约不符');
  }
  return c;
}

export function runtimeBuildTag(base: string, versionId: string) {
  const slash = base.lastIndexOf('/');
  const colon = base.lastIndexOf(':');
  return `${colon > slash ? base.slice(0, colon) : base}:runtime-env-${versionId}`;
}

export function parseRuntimeResource(o: unknown) {
  return {
    environmentId: str(o, 'environmentId'),
    versionId: str(o, 'versionId'),
    imageTag: str(o, 'imageTag'),
  };
}
