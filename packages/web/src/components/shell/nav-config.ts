import type { AuthMe } from '@agentport/shared';
import { ArrowLeft, Wrench } from 'lucide-react';
import {
  type AuthenticatedMe,
  BUILD_MENU,
  canAny,
  homePath,
  type MenuItem,
  OPERATIONS_MENU,
  PERSONAL_NAV_GROUPS,
  PLATFORM_MENU,
  RESOURCE_MENU,
  type ROUTE_META,
  WORK_MENU,
} from '../../lib/access.js';

type NavItem = MenuItem & { navGroup?: 'resources' };
export type NavGroup = { label: string; items: readonly NavItem[] };
export type ShellRouteMeta = (typeof ROUTE_META)[string];

export const COLLAPSE_KEY = 'agentport:nav-collapsed';

const AVATAR_TONES = [
  'bg-avatar-1',
  'bg-avatar-2',
  'bg-avatar-3',
  'bg-avatar-4',
  'bg-avatar-5',
  'bg-avatar-6',
] as const;

const opsNavTargets = new Set([...OPERATIONS_MENU, ...PLATFORM_MENU].map((item) => item.to));
const resourceNavTargets = new Set<string>(RESOURCE_MENU.map((item) => item.to));

export const isResourceTarget = (target: string | undefined) =>
  target !== undefined && resourceNavTargets.has(target);

export function pickAvatarTone(seed: string): string {
  let n = 0;
  for (const ch of seed) n = (n + (ch.codePointAt(0) ?? 0)) % 9973;
  return AVATAR_TONES[n % AVATAR_TONES.length] ?? AVATAR_TONES[0];
}

const visibleItems = (me: AuthMe | undefined, items: readonly MenuItem[]) =>
  items.filter((item) => item.permissionIds.length === 0 || canAny(me, item.permissionIds));

const toGroups = (entries: ReadonlyArray<readonly [string, readonly NavItem[]]>): NavGroup[] =>
  entries.flatMap(([label, items]) => (items.length > 0 ? [{ label, items }] : []));

export function resolveShellNav(
  me: AuthMe | undefined,
  user: AuthenticatedMe | null,
  meta: ShellRouteMeta | undefined,
) {
  const home = homePath(me);
  const personalContext = meta?.personal === true;
  const isOps = meta ? opsNavTargets.has(meta.to) : false;
  const resourceTarget = user
    ? (RESOURCE_MENU.find((item) => canAny(user, item.permissionIds))?.to ?? null)
    : null;
  const personalGroups = PERSONAL_NAV_GROUPS.map((g) => ({
    label: g.label,
    items: visibleItems(me, g.items),
  })).filter((g) => g.items.length > 0);
  const buildItems: NavItem[] = visibleItems(me, BUILD_MENU).map((item) =>
    item.navGroup === 'resources' && resourceTarget ? { ...item, to: resourceTarget } : item,
  );
  const navGroups = personalContext
    ? personalGroups
    : isOps
      ? toGroups([
          ['运维', visibleItems(me, OPERATIONS_MENU)],
          ['平台', visibleItems(me, PLATFORM_MENU)],
        ])
      : toGroups([
          ['工作', visibleItems(me, WORK_MENU)],
          ['构建', buildItems],
        ]);
  const firstOps = [...OPERATIONS_MENU, ...PLATFORM_MENU].find((item) =>
    canAny(me, item.permissionIds),
  );
  const bottomEntry = personalContext
    ? home !== null
      ? { to: home, label: '返回工作区', icon: ArrowLeft }
      : null
    : isOps
      ? home !== null && !opsNavTargets.has(home)
        ? { to: home, label: '返回工作区', icon: ArrowLeft }
        : null
      : firstOps
        ? { to: firstOps.to, label: '运维', icon: Wrench }
        : null;
  const allowed =
    meta !== undefined && (meta.permissionIds.length === 0 || canAny(me, meta.permissionIds));
  return { home, personalContext, personalGroups, navGroups, bottomEntry, allowed };
}

export type ShellNav = ReturnType<typeof resolveShellNav>;
