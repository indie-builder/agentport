/// <reference types="bun" />
import { describe, expect, test } from 'bun:test';

import { type AuthMe, type PermissionGrant, PERMISSIONS } from '@agentport/shared';

import {
  authenticated,
  buildPermissionTree,
  can,
  canAny,
  filterPermissionTree,
  groupLeafIds,
  hasAnyGrant,
  homePath,
  ROUTE_META,
} from '../src/lib/access.js';
import { formatCronRunTime, getNextCronRuns, parseCronExpression } from '../src/lib/cron-preview.js';

const makeMe = (grants: PermissionGrant[]): AuthMe => ({
  authenticated: true,
  user: { businessId: 'u_1', username: 'alice', name: 'Alice' },
  roles: [],
  grants,
});

describe('web access helpers & permission tree', () => {
  test('authenticated, can, canAny, and hasAnyGrant handle anonymous and granted states', () => {
    expect(authenticated(undefined)).toBeNull();
    expect(authenticated({ authenticated: false })).toBeNull();
    expect(can(undefined, 'agents.read')).toBe(false);
    expect(can({ authenticated: false }, 'agents.read')).toBe(false);

    const me = makeMe([{ permissionId: 'agents.read', scope: 'authorized_agents' }]);
    expect(authenticated(me)?.user.businessId).toBe('u_1');
    expect(can(me, 'agents.read')).toBe(true);
    expect(can(me, 'agents.create')).toBe(false);
    expect(canAny(me, ['agents.create', 'agents.read'])).toBe(true);
    expect(canAny(me, ['audit.read', 'roles.read'])).toBe(false);
    expect(hasAnyGrant(['agents.read', 'runs.read'], 'runs.read')).toBe(true);
    expect(hasAnyGrant(['agents.read'], 'runs.read')).toBe(false);
  });

  test('homePath resolves highest-priority accessible route or null when none match', () => {
    expect(homePath(undefined)).toBeNull();
    expect(homePath({ authenticated: false })).toBeNull();
    expect(homePath(makeMe([{ permissionId: 'overview.read', scope: 'own_data' }]))).toBeNull();

    expect(homePath(makeMe([{ permissionId: 'roles.read', scope: 'platform' }]))).toBe('/roles');

    expect(
      homePath(
        makeMe([
          { permissionId: 'roles.read', scope: 'platform' },
          { permissionId: 'market.read', scope: 'platform' },
          { permissionId: 'conversations.read', scope: 'own_data' },
        ]),
      ),
    ).toBe('/chat');

    expect(homePath(makeMe([{ permissionId: 'market.read', scope: 'platform' }]))).toBe('/skills');
  });

  test('buildPermissionTree, groupLeafIds, and filterPermissionTree organize and prune hierarchy accurately', () => {
    const tree = buildPermissionTree(PERMISSIONS);
    expect(tree.length).toBeGreaterThan(0);

    // Every permission in PERMISSIONS appears exactly once across the built tree
    const collectedIds = tree.flatMap(groupLeafIds);
    expect(collectedIds).toHaveLength(PERMISSIONS.length);
    expect(new Set(collectedIds).size).toBe(PERMISSIONS.length);

    // Blank query returns all top-level groups
    expect(filterPermissionTree(tree, '   ')).toHaveLength(tree.length);

    // Filtering by permission id or label keeps only matching branches and leaves
    const auditFiltered = filterPermissionTree(tree, 'AUDIT.READ');
    expect(auditFiltered.flatMap(groupLeafIds)).toEqual(['audit.read']);

    const noMatch = filterPermissionTree(tree, '__nonexistent_perm__');
    expect(noMatch).toEqual([]);

    // Route metadata invariants for personal & immersive routes
    expect(ROUTE_META['/_shell/personal/profile']).toMatchObject({
      personal: true,
      selfService: true,
      accountProfile: true,
    });
    expect(ROUTE_META['/_shell/chat']?.immersive).toBe(true);
    expect(ROUTE_META['/_shell/channels/$channelId']?.immersive).toBe(true);
  });
});

describe('cron-preview edge cases', () => {
  test('supports month/weekday aliases, case-insensitivity, ranges with steps, and 0/7 Sunday deduplication', () => {
    const parsed = parseCronExpression('5-35/15 8-12/2 1,15 JAN-MAR mon,SUN,7');
    expect(parsed).not.toBeNull();
    expect(parsed?.minuteList).toEqual([5, 20, 35]);
    expect(parsed?.hourList).toEqual([8, 10, 12]);
    expect(parsed?.monthList).toEqual([1, 2, 3]);
    expect(parsed?.daysOfWeekWildcard).toBe(false);
    expect(parsed?.daysOfWeek.has(0)).toBe(true);
    expect(parsed?.daysOfWeek.has(1)).toBe(true);
    expect(parsed?.daysOfWeek.size).toBe(2);

    // Step starting from explicit minute atom: 15/20 -> 15, 35, 55
    expect(parseCronExpression('15/20 * * * *')?.minuteList).toEqual([15, 35, 55]);
  });

  test('applies standard cron OR semantics when both day-of-month and day-of-week are constrained', () => {
    // 2026-06-14 is Sunday. 15th is Monday; 22nd is Monday.
    // Expression: 09:00 on the 15th OR on Fridays (5).
    // Expect: Mon 2026-06-15 (15th), Fri 2026-06-19 (Fri), Fri 2026-06-26 (Fri)
    const from = new Date('2026-06-14T00:00:00.000Z');
    const runs = getNextCronRuns('0 9 15 * 5', 3, { from, timeZone: 'UTC' });
    expect(runs?.map((d) => d.toISOString())).toEqual([
      '2026-06-15T09:00:00.000Z',
      '2026-06-19T09:00:00.000Z',
      '2026-06-26T09:00:00.000Z',
    ]);
  });

  test('advances strictly past exact minute match, rolls across years, and finds leap-day runs', () => {
    // Exact boundary at 10:15:00.000Z must NOT return 10:15:00.000Z itself
    const exactBoundary = new Date('2026-06-15T10:15:00.000Z');
    const nextQuarter = getNextCronRuns('*/15 * * * *', 1, { from: exactBoundary, timeZone: 'UTC' });
    expect(nextQuarter?.map((d) => d.toISOString())).toEqual(['2026-06-15T10:30:00.000Z']);

    // Year rollover
    const newYearsEve = new Date('2026-12-31T23:59:00.000Z');
    const janFirst = getNextCronRuns('0 0 1 1 *', 1, { from: newYearsEve, timeZone: 'UTC' });
    expect(janFirst?.map((d) => d.toISOString())).toEqual(['2027-01-01T00:00:00.000Z']);

    // Leap day across non-leap years within 5-year lookahead
    const beforeLeap = new Date('2026-03-01T00:00:00.000Z');
    const leapRun = getNextCronRuns('0 12 29 2 *', 1, { from: beforeLeap, timeZone: 'UTC' });
    expect(leapRun?.map((d) => d.toISOString())).toEqual(['2028-02-29T12:00:00.000Z']);
  });

  test('handles DST transitions and invalid inputs gracefully', () => {
    // America/New_York springs forward on 2026-03-08 (EST -05:00 -> EDT -04:00 at 02:00 local)
    const beforeSpringDst = new Date('2026-03-08T05:00:00.000Z'); // 00:00 EST
    const dstRuns = getNextCronRuns('30 3 * * *', 2, { from: beforeSpringDst, timeZone: 'America/New_York' });
    expect(dstRuns?.map((d) => d.toISOString())).toEqual([
      '2026-03-08T07:30:00.000Z', // 03:30 EDT (-04:00)
      '2026-03-09T07:30:00.000Z',
    ]);

    expect(getNextCronRuns('0 9 * * *', 0)).toEqual([]);
    expect(getNextCronRuns('0 9 * * *', 3, { from: new Date(Number.NaN) })).toBeNull();
    expect(parseCronExpression('10-5 * * * *')).toBeNull();
    expect(parseCronExpression('0 0 1-2-3 * *')).toBeNull();
    expect(parseCronExpression('0 0 * * * *')).toBeNull();
    expect(parseCronExpression('*/-1 * * * *')).toBeNull();

    // formatCronRunTime falls back cleanly on invalid timezone without throwing
    const formatted = formatCronRunTime(new Date('2026-06-15T09:00:00.000Z'), 'Bad/Zone');
    expect(formatted.length).toBeGreaterThan(0);
  });
});
