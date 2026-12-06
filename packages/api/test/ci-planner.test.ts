import { describe, expect, it } from 'bun:test';

import { parseCiArgs, planCi } from '../../../scripts/ci-planner.js';
import { resolveStageEnv } from '../../../scripts/ci.js';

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
});
