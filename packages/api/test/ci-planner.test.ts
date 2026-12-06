import { describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { createCiCache } from '../../../scripts/ci-cache.js';
import { parseCiArgs, planCi } from '../../../scripts/ci-planner.js';
import { resolveStageEnv } from '../../../scripts/ci.js';

async function withTempCiRepo(fn: (root: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'agentport-ci-cache-'));
  try {
    const init = Bun.spawnSync(['git', 'init'], { cwd: root, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    if (!init.success) throw new Error(`git init failed: ${init.stderr.toString('utf8')}`);
    const files: Record<string, string> = {
      'scripts/ci.ts': '// v1\n',
      'scripts/ci-planner.ts': '// v1\n',
      'scripts/ci-cache.ts': '// v1\n',
      'packages/api/src/index.ts': 'export const ok = true;\n',
      'packages/api/test/ci-planner.test.ts': '// test\n',
    };
    for (const [rel, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      await Bun.write(join(root, rel), content);
    }
    await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function withEnvOverrides(overrides: Record<string, string | undefined>, fn: () => Promise<void>) {
  const previous = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(overrides)) {
    previous.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    await fn();
  } finally {
    for (const [k, v] of previous) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe('ci planner and direct exec env', () => {
  it('sets NODE_ENV=production on build:web and merges spec.env over caller env', () => {
    const plan = planCi({ options: parseCiArgs([]), changedFiles: [] });
    const buildWeb = plan.stages.find((s) => s.stage === 'build:web');
    expect(buildWeb).toBeDefined();
    expect(buildWeb?.enabled).toBe(true);
    expect(buildWeb?.exec).toEqual({
      kind: 'bin',
      bin: 'packages/web/node_modules/.bin/vite',
      args: ['build'],
      cwd: 'packages/web',
      env: { NODE_ENV: 'production' },
    });

    const merged = resolveStageEnv(buildWeb!, true, { PATH: '/usr/bin', NODE_ENV: 'development' });
    expect(merged.NODE_ENV).toBe('production');
    expect(merged.PATH).toBe('/usr/bin');
    expect(merged.AGENTPORT_DIST_FRESH_CHECKED).toBeUndefined();

    const testStage = plan.stages.find((s) => s.stage === 'test');
    expect(testStage).toBeDefined();
    const testEnv = resolveStageEnv(testStage!, true, { PATH: '/usr/bin' });
    expect(testEnv.AGENTPORT_DIST_FRESH_CHECKED).toBe('1');
  });

  it('schedules full backend tests including ci-planner.test.ts when CI scripts change in ci:changed', () => {
    for (const file of ['scripts/ci-planner.ts', 'scripts/ci.ts', 'scripts/ci-cache.ts']) {
      const plan = planCi({ options: parseCiArgs(['--changed']), changedFiles: [file] });
      const testStage = plan.stages.find((s) => s.stage === 'test');
      expect(testStage?.enabled).toBe(true);
      expect(testStage?.args).toEqual(['run', 'test:sharded']);
    }
  });

  it('invalidates the test cache fingerprint when ci-planner.ts, ci.ts, or ci-cache.ts changes', async () => {
    await withTempCiRepo(async (root) => {
      const testStage = planCi({ options: parseCiArgs([]), changedFiles: [] }).stages.find((s) => s.stage === 'test')!;

      const recordAndVerifyHit = async () => {
        const cache = await createCiCache(root);
        const miss = await cache.checkStage(testStage, true);
        expect(miss.hit).toBe(false);
        if (!miss.hit) await cache.recordPass(miss.prepared);
        const hit = await (await createCiCache(root)).checkStage(testStage, true);
        expect(hit.hit).toBe(true);
      };

      await recordAndVerifyHit();

      for (const file of ['scripts/ci-planner.ts', 'scripts/ci.ts', 'scripts/ci-cache.ts']) {
        await Bun.write(join(root, file), `// modified ${file}\n`);
        const afterEdit = await (await createCiCache(root)).checkStage(testStage, true);
        expect(afterEdit.hit).toBe(false);
        await recordAndVerifyHit();
      }
    });
  });

  it('invalidates the test cache fingerprint when DATABASE_URL, REDIS_URL, or AGENTPORT_SKIP_DIST_CHECK changes', async () => {
    await withTempCiRepo(async (root) => {
      const testStage = planCi({ options: parseCiArgs([]), changedFiles: [] }).stages.find((s) => s.stage === 'test')!;
      const baseline = {
        DATABASE_URL: 'postgres://localhost:5432/db_a',
        REDIS_URL: 'redis://localhost:6379/0',
        AGENTPORT_SKIP_DIST_CHECK: undefined,
      };

      await withEnvOverrides(baseline, async () => {
        const cache = await createCiCache(root);
        const probe = await cache.checkStage(testStage, false);
        expect(probe.hit).toBe(false);
        if (!probe.hit) await cache.recordPass(probe.prepared);
        expect((await (await createCiCache(root)).checkStage(testStage, true)).hit).toBe(true);
      });

      const variants: Record<string, string | undefined>[] = [
        { ...baseline, DATABASE_URL: 'postgres://localhost:5432/db_b' },
        { ...baseline, REDIS_URL: 'redis://localhost:6379/1' },
        { ...baseline, AGENTPORT_SKIP_DIST_CHECK: '1' },
      ];
      for (const env of variants) {
        await withEnvOverrides(env, async () => {
          const probe = await (await createCiCache(root)).checkStage(testStage, true);
          expect(probe.hit).toBe(false);
        });
      }

      await withEnvOverrides(baseline, async () => {
        expect((await (await createCiCache(root)).checkStage(testStage, true)).hit).toBe(true);
      });
    });
  });

  it('isolates partial --packages=... test cache slots without clobbering the full test cache', async () => {
    await withTempCiRepo(async (root) => {
      const fullTest = planCi({ options: parseCiArgs([]), changedFiles: [] }).stages.find((s) => s.stage === 'test')!;
      const partialApi = planCi({
        options: parseCiArgs(['--changed']),
        changedFiles: ['packages/api/src/index.ts'],
      }).stages.find((s) => s.stage === 'test')!;
      const partialCore = planCi({
        options: parseCiArgs(['--changed']),
        changedFiles: ['packages/core/src/index.ts'],
      }).stages.find((s) => s.stage === 'test')!;

      expect(partialApi.args).toEqual(['run', 'test:sharded', '--packages=api']);
      expect(partialCore.args).toEqual(['run', 'test:sharded', '--packages=core,db,worker,api']);

      const c1 = await createCiCache(root);
      const fullProbe = await c1.checkStage(fullTest, false);
      expect(fullProbe.hit).toBe(false);
      if (!fullProbe.hit) await c1.recordPass(fullProbe.prepared);

      const stagesDir = join(root, '.cache', 'ci', 'v2', 'stages');
      expect(existsSync(join(stagesDir, 'test.json'))).toBe(true);

      const c2 = await createCiCache(root);
      const apiProbe = await c2.checkStage(partialApi, true);
      expect(apiProbe.hit).toBe(false);
      if (!apiProbe.hit) await c2.recordPass(apiProbe.prepared);

      const c3 = await createCiCache(root);
      const coreProbe = await c3.checkStage(partialCore, true);
      expect(coreProbe.hit).toBe(false);
      if (!coreProbe.hit) await c3.recordPass(coreProbe.prepared);

      const c4 = await createCiCache(root);
      expect((await c4.checkStage(fullTest, true)).hit).toBe(true);
      expect((await c4.checkStage(partialApi, true)).hit).toBe(true);
      expect((await c4.checkStage(partialCore, true)).hit).toBe(true);
      expect(readdirSync(stagesDir).sort()).toHaveLength(3);
    });
  });
});
