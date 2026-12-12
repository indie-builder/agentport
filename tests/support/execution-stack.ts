import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

export const DATA_DOMAIN_TOOL_MARKER = 'E2E-DD-TOOL';
export const DATA_DOMAIN_SQL = 'select * from employees order by id';
export const OUTPUT_WRITE_MARKER = 'E2E-OUTPUT-WRITE';
export const FEEDBACK_BAD_MARKER = 'E2E-FEEDBACK-BAD';
export const FEEDBACK_GOOD_MARKER = 'E2E-FEEDBACK-GOOD';

const field = (o: unknown, k: string): unknown => (
  assert(typeof o === 'object' && o !== null, '隔离契约必须是对象'),
  Reflect.get(o, k)
);
const str = (o: unknown, k: string, opt = false) => {
  const v = field(o, k);
  if (opt && v === undefined) return undefined;
  assert(typeof v === 'string' && v.length > 0, `隔离契约缺少${opt ? '合法的 ' : ' '}${k}`);
  return v;
};
const pid = (o: unknown, k: string) => {
  const v = field(o, k);
  assert(typeof v === 'number' && Number.isSafeInteger(v) && v > 0);
  return v;
};

export function parseExecutionContract(o: unknown) {
  const s = (k: string) => str(o, k)!;
  assert.equal(s('kind'), 'e2e-channel-execution');
  const [wren, duck] = [str(o, 'wrenRuntimeUrl', true), str(o, 'duckdbDir', true)];
  const a = { appUrl: s('appUrl'), databaseUrl: s('databaseUrl'), databaseName: s('databaseName') };
  const b = { redisUrl: s('redisUrl'), redisContainerId: s('redisContainerId'), fakeModelUrl: s('fakeModelUrl') };
  const p = { sandboxImage: s('sandboxImage'), ownerPid: pid(o, 'ownerPid'), workerPid: pid(o, 'workerPid') };
  const opt = { ...(wren ? { wrenRuntimeUrl: wren } : {}), ...(duck ? { duckdbDir: duck } : {}) };
  const c = { kind: 'e2e-channel-execution', ...a, ...b, ...p, token: s('token'), ...opt };
  assert.match(c.databaseName, /^e2e_channel_[a-f0-9]{16}$/);
  assert.match(c.redisContainerId, /^[a-f0-9]{64}$/);
  assert(c.token.length >= 32);
  return c;
}

export async function requireExecutionStack() {
  const path = process.env.E2E_EXECUTION_CONTRACT;
  if (!path) throw new Error('拒绝执行：缺少隔离契约；使用 E2E_CHANNEL_MODE=execution bun scripts/e2e-channel.ts');
  const c = parseExecutionContract(JSON.parse(readFileSync(path, 'utf8')));
  const e1 = { E2E_APP_URL: c.appUrl, E2E_DATABASE_URL: c.databaseUrl, E2E_REDIS_URL: c.redisUrl };
  for (const [k, v] of Object.entries({ ...e1, E2E_FAKE_MODEL_URL: c.fakeModelUrl }))
    if (process.env[k] !== v) throw new Error(`拒绝执行：${k} 与契约不符`);
  if (new URL(c.databaseUrl).pathname !== `/${c.databaseName}`) throw new Error('拒绝执行：数据库身份与契约不符');
  process.kill(c.ownerPid, 0);
  process.kill(c.workerPid, 0);
  const init = { headers: { authorization: `Bearer ${c.token}` }, signal: AbortSignal.timeout(5_000) };
  const r = await fetch(`${c.fakeModelUrl}/__e2e_execution`, init);
  if (!r.ok || JSON.stringify(parseExecutionContract(await r.json())) !== JSON.stringify(c))
    throw new Error('拒绝执行：受控假模型与实时契约不符');
  return c;
}

export function runtimeBuildTag(base: string, versionId: string) {
  const i = base.lastIndexOf(':');
  return `${i > base.lastIndexOf('/') ? base.slice(0, i) : base}:runtime-env-${versionId}`;
}

export const parseRuntimeResource = (o: unknown) => {
  const [environmentId, versionId, imageTag] = [str(o, 'environmentId')!, str(o, 'versionId')!, str(o, 'imageTag')!];
  return { environmentId, versionId, imageTag };
};
