import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseRuntimeResource, runtimeBuildTag } from '../../tests/support/execution-stack.js';
import type { StackConfig, StackContext } from './infra.js';
import { assert, fail, freePort, info, logStep, run, spawnService } from './proc.js';

export async function ensureSandboxImage(
  config: StackConfig,
  image: string,
  executionTags: Set<string>,
) {
  const sh = (args: string[], timeoutMs = 60_000) =>
    run('docker', args, { repo: config.repo, timeoutMs, signal: config.abort.signal });
  logStep('检查 Docker 与沙盒镜像');
  const docker = await sh(['version', '--format', '{{.Server.Version}}'], 15_000);
  if (docker.code !== 0) fail(`Docker 不可用：${docker.stderr.trim()}`);
  info(`Docker ${docker.stdout.trim()}`);
  if (config.suiteMode) return { image, imageId: null };

  const entry = 'dist/session-supervisor.js';
  const inspect = async (tag: string) => {
    const r = await sh(['image', 'inspect', tag, '--format', '{{.Id}}'], 15_000);
    return r.code === 0 ? r.stdout.trim() : null;
  };
  const probe = async () =>
    (await inspect(image)) !== null &&
    (await sh(['run', '--rm', '--entrypoint', 'ls', image, entry], 30_000)).code === 0;

  const ready = await probe();
  const rebuild = process.env.E2E_CHANNEL_REBUILD_IMAGE === '1';
  if (config.executionMode && (!ready || rebuild))
    fail('execution 模式要求已构建的沙盒基座，不允许覆盖已有 tag');
  if (!ready || rebuild) {
    info(
      ready
        ? '按 E2E_CHANNEL_REBUILD_IMAGE=1 重建沙盒镜像'
        : `镜像 ${image} 缺失或不含 ${entry}，开始构建（可能需要几分钟）`,
    );
    const built = await sh(['build', '--target', 'sandbox', '-t', image, '.'], 900_000);
    if (built.code !== 0) fail(`构建 ${image} 失败：${built.stderr.trim().slice(-2000)}`);
  }
  const imageId = await inspect(image);
  assert(imageId !== null, `沙盒镜像可用：${image}`);
  assert(await probe(), `镜像包含当前 supervisor：${entry}`);
  info(`image id: ${imageId}`);
  if (!config.executionMode) return { image, imageId };

  const isolatedTag = `agentport/e2e-${crypto.getRandomValues(new Uint8Array(12)).toHex()}:base`;
  const tagged = await sh(['tag', imageId, isolatedTag]);
  if (tagged.code !== 0) fail(tagged.stderr);
  executionTags.add(isolatedTag);
  executionTags.add(
    `${isolatedTag.slice(0, isolatedTag.lastIndexOf(':'))}:runtime-base-${imageId.slice(7, 19)}`,
  );
  info(`本轮独享基座 tag：${isolatedTag}`);
  return { image: isolatedTag, imageId };
}

export async function startWrenRuntime(ctx: StackContext, python: string): Promise<string> {
  logStep('启动真实 Wren 语义层运行时（DuckDB 样例库）');
  const wrenDir = join(ctx.runRoot, 'wren'),
    dbDir = join(wrenDir, 'db');
  await mkdir(dbDir, { recursive: true });
  const seedScript = join(wrenDir, 'seed.py');
  await Bun.write(
    seedScript,
    [
      'import duckdb, sys',
      'conn = duckdb.connect(sys.argv[1])',
      'conn.execute("create table employees (id integer, name varchar, department varchar, salary integer, region varchar, bonus integer)")',
      "conn.execute(\"insert into employees values (1, 'Alice', 'HR', 90000, 'north', 5000), (2, 'Bob', 'HR', 80000, 'south', 4000), (3, 'Carol', 'Sales', 70000, 'north', 3000), (4, 'Dave', 'Sales', 60000, 'south', 2000), (5, 'Eve', 'Sales', 95000, 'north', 1000)\")",
      'conn.close()',
    ].join('\n'),
  );
  const seeded = await run(python, [seedScript, join(dbDir, 'warehouse.duckdb')], {
    repo: ctx.config.repo,
    timeoutMs: 60_000,
    signal: ctx.config.abort.signal,
  });
  if (seeded.code !== 0) fail(`DuckDB 样例库初始化失败：${seeded.stderr.trim().slice(-2000)}`);
  ctx.duckdbDir = dbDir;

  const port = await freePort(),
    url = `http://127.0.0.1:${port}`;
  const wren = await spawnService({
    name: 'wren runtime',
    cmd: python,
    args: [join(ctx.config.repo, 'infra/wren-runtime/app.py')],
    cwd: ctx.config.repo,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      PORT: String(port),
      WREN_RUNTIME_HOST: '127.0.0.1',
    },
    readyTimeoutMs: 60_000,
    readyLabel: 'Wren 运行时 /health',
    signal: ctx.config.abort.signal,
    isReady: async () => {
      try {
        return (await fetch(`${url}/health`)).status === 200;
      } catch {
        return false;
      }
    },
  });
  ctx.wrenRuntimeProcess = wren.child;
  ctx.wrenTail = wren.tail;
  info(`Wren 运行时：${url}；DuckDB：${dbDir}`);
  return url;
}

export async function cleanupExecutionImages(ctx: StackContext): Promise<void> {
  const resources = join(ctx.runRoot, 'runtime-resources.jsonl');
  if (existsSync(resources)) {
    for (const line of (await readFile(resources, 'utf8')).split('\n').filter(Boolean)) {
      const r = parseRuntimeResource(JSON.parse(line));
      if (r.imageTag !== runtimeBuildTag(ctx.image, r.versionId))
        fail(`拒绝清理非本轮 tag：${r.imageTag}`);
      ctx.executionTags.add(r.imageTag);
    }
  }
  const rows = await ctx.dbClient.unsafe<
    { id: string; environment_id: string; image_tag: string | null }[]
  >(
    'select v.id, v.environment_id, v.image_tag from runtime_environment_versions v join runtime_environments e on e.id = v.environment_id where e.is_default = false',
  );
  for (const v of rows) {
    const tag = v.image_tag ?? runtimeBuildTag(ctx.image, v.id);
    if (tag !== runtimeBuildTag(ctx.image, v.id)) fail(`非本轮构建 tag：${tag}`);
    ctx.executionTags.add(tag);
    info(
      `回收数据库登记：${JSON.stringify({ environmentId: v.environment_id, versionId: v.id, imageTag: tag })}`,
    );
  }
  const errors: unknown[] = [];
  for (const tag of ctx.executionTags) {
    try {
      const sh = (args: string[]) => run('docker', args, { repo: ctx.config.repo });
      const inspected = await sh(['image', 'inspect', tag, '--format', '{{.Id}}']);
      if (inspected.code === 0) {
        const removed = await sh(['image', 'rm', tag]);
        if (removed.code !== 0) fail(`删除 ${tag} 失败：${removed.stderr}`);
      } else if (!/No such image|No such object/i.test(inspected.stderr))
        fail(`检查 ${tag} 失败：${inspected.stderr}`);
      const absent = await sh(['image', 'inspect', tag]);
      assert(
        absent.code !== 0 && /No such image|No such object/i.test(absent.stderr),
        `精确 tag 已不存在：${tag}`,
      );
    } catch (err) {
      errors.push(err);
    }
  }
  if (errors.length) throw new AggregateError(errors, '本轮镜像清理失败');
}
