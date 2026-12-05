import {
  ACCESS_SCOPES,
  type AccessScope,
  type AuthMe,
  type PermissionDefinition,
  type PermissionId,
} from '@agentport/shared';
import * as I from 'lucide-react';

export type AuthenticatedMe = Extract<AuthMe, { authenticated: true }>;
export const SCOPE_LABELS = Object.fromEntries(ACCESS_SCOPES.map((s) => [s.id, s.label])) as Record<
  AccessScope,
  string
>;
export const SCOPE_ORDER: readonly AccessScope[] = ACCESS_SCOPES.map((s) => s.id);
export const authenticated = (me: AuthMe | undefined): AuthenticatedMe | null =>
  me?.authenticated ? me : null;
export const can = (me: AuthMe | undefined, id: PermissionId): boolean =>
  authenticated(me)?.grants.some((g) => g.permissionId === id) ?? false;
export const canAny = (me: AuthMe | undefined, ids: readonly PermissionId[]): boolean =>
  ids.some((id) => can(me, id));
export const hasAnyGrant = (grantIds: readonly PermissionId[], id: PermissionId): boolean =>
  grantIds.includes(id);

export type MenuItem = {
  to: string;
  label: string;
  icon: typeof I.Cable;
  permissionIds: readonly PermissionId[];
  navGroup?: 'resources';
};
type NavRouteMeta = MenuItem & {
  immersive?: boolean;
  selfService?: boolean;
  personal?: boolean;
  notifications?: boolean;
  accountProfile?: boolean;
};

const p = (
  to: string,
  label: string,
  icon: typeof I.Cable,
  ...permissionIds: PermissionId[]
): MenuItem => ({
  to,
  label,
  icon,
  permissionIds,
});

const pages = {
  agents: p('/agents', '找专家', I.Users, 'agents.read'),
  chat: p('/chat', '对话', I.MessagesSquare, 'conversations.read'),
  channels: p('/channels', '频道', I.Hash, 'conversations.read'),
  schedules: p('/schedules', '定时任务', I.CalendarClock, 'schedules.read'),
  skills: p('/skills', '技能', I.Sparkles, 'skills.read', 'market.read'),
  servers: p('/servers', '连接器', I.Cable, 'servers.read'),
  plugins: p('/plugins', '插件', I.Puzzle, 'plugins.read'),
  knowledge: p('/knowledge', '知识库', I.LibraryBig, 'knowledge.read'),
  eval: p('/eval', '评估', I.FlaskConical, 'eval.read'),
  operations: p('/operations', '概况', I.LayoutDashboard, 'operations.read'),
  runs: p('/runs', '运行', I.Activity, 'runs.read'),
  dataDomains: p('/data-domains', '数据域', I.Database, 'data_domains.read'),
  runtimeEnvironments: p(
    '/runtime-environments',
    '运行环境',
    I.Container,
    'runtime_environments.read',
  ),
  audit: p('/audit', '审计', I.ScrollText, 'audit.read'),
  accounts: p('/accounts', '账户', I.KeyRound, 'accounts.read'),
  roles: p('/roles', '角色', I.Users, 'roles.read'),
  governance: p('/governance', '治理', I.Scale, 'governance.read'),
  integrations: p('/integrations', '集成', I.Plug, 'integrations.read'),
  models: p('/models', '模型供应商', I.Cpu, 'models.read'),
  securityOps: p('/security', '安全运营', I.ShieldAlert, 'security.read'),
  notifications: p('/notifications', '通知与待办', I.Bell),
  search: p('/search', '搜索', I.Search),
  work: p('/personal/work', '会话与成果', I.History, 'conversations.read'),
  profile: p('/personal/profile', '个人资料', I.User),
  memory: p('/personal/memory', '个人记忆', I.Brain, 'personal_memory.read'),
  reviews: p('/personal/reviews', '记忆提案', I.History, 'personal_memory.read'),
  security: p('/personal/security', '账号安全', I.KeyRound),
  shares: p('/personal/shares', '我的分享', I.Share2, 'conversations.share'),
  usage: p('/personal/usage', '使用记录', I.Activity, 'overview.read', 'runs.read'),
};

export const WORK_MENU: readonly MenuItem[] = [
  pages.agents,
  pages.chat,
  pages.channels,
  pages.schedules,
];
export const PERSONAL_NAV_GROUPS: readonly { label: string; items: readonly MenuItem[] }[] = [
  { label: '与专家协作', items: [pages.memory, pages.reviews] },
  { label: '工作记录', items: [pages.work, pages.shares, pages.usage] },
  { label: '账号', items: [pages.profile, pages.security] },
];
export const RESOURCE_SECTIONS = {
  skills: pages.skills,
  servers: pages.servers,
  plugins: pages.plugins,
  knowledge: pages.knowledge,
  dataDomains: pages.dataDomains,
};
export const RESOURCE_MENU = Object.values(RESOURCE_SECTIONS);
export const BUILD_MENU: readonly MenuItem[] = [
  {
    ...p('/skills', '资源', I.Cable, ...RESOURCE_MENU.flatMap((x) => x.permissionIds)),
    navGroup: 'resources',
  },
  pages.eval,
];
export const OPERATIONS_MENU: readonly MenuItem[] = [
  pages.operations,
  pages.runs,
  pages.runtimeEnvironments,
  pages.audit,
];
export const PLATFORM_MENU: readonly MenuItem[] = [
  pages.accounts,
  pages.roles,
  pages.governance,
  pages.models,
  pages.securityOps,
  pages.integrations,
];

const HOME_ORDER = [
  ...WORK_MENU,
  ...RESOURCE_MENU,
  pages.eval,
  ...OPERATIONS_MENU,
  ...PLATFORM_MENU,
];
export const homePath = (me: AuthMe | undefined): string | null =>
  HOME_ORDER.find((item) => canAny(me, item.permissionIds))?.to ?? null;

const per = (m: MenuItem, extra?: Partial<NavRouteMeta>): NavRouteMeta => ({
  ...m,
  personal: true,
  selfService: true,
  ...extra,
});
const profileMeta = per(pages.profile, { accountProfile: true });

export const ROUTE_META: Readonly<Record<string, NavRouteMeta>> = {
  '/_shell/agents/': pages.agents,
  '/_shell/agents/$agentId': pages.agents,
  '/_shell/chat': { ...pages.chat, immersive: true },
  '/_shell/notifications': { ...pages.notifications, selfService: true, notifications: true },
  '/_shell/search': pages.search,
  '/_shell/channels/': pages.channels,
  '/_shell/channels/$channelId': { ...pages.channels, immersive: true },
  '/_shell/personal/': profileMeta,
  '/_shell/personal/profile': profileMeta,
  '/_shell/personal/work': per(pages.work),
  '/_shell/personal/memory': per(pages.memory),
  '/_shell/personal/reviews': per(pages.reviews),
  '/_shell/personal/security': per(pages.security),
  '/_shell/personal/shares': per(pages.shares),
  '/_shell/personal/usage': per(pages.usage),
  '/_shell/schedules': pages.schedules,
  '/_shell/skills': { ...pages.skills, label: '资源' },
  '/_shell/servers': pages.servers,
  '/_shell/plugins/': pages.plugins,
  '/_shell/plugins/$pluginId': pages.plugins,
  '/_shell/knowledge/': pages.knowledge,
  '/_shell/knowledge/$baseId': pages.knowledge,
  '/_shell/data-domains/': pages.dataDomains,
  '/_shell/data-domains/$dataDomainId': pages.dataDomains,
  '/_shell/eval': pages.eval,
  '/_shell/operations': pages.operations,
  '/_shell/runs/': pages.runs,
  '/_shell/runs/$runId': pages.runs,
  '/_shell/runtime-environments/': pages.runtimeEnvironments,
  '/_shell/runtime-environments/$environmentId': pages.runtimeEnvironments,
  '/_shell/audit': pages.audit,
  '/_shell/accounts': pages.accounts,
  '/_shell/roles': pages.roles,
  '/_shell/governance': pages.governance,
  '/_shell/models': pages.models,
  '/_shell/security': pages.securityOps,
  '/_shell/integrations': pages.integrations,
  '/_shell/': p('/', '首页', I.Home),
  '/_shell/$': p('/', '页面不存在', I.CircleAlert),
};

export type PermissionTreeGroup = {
  key: string;
  path: readonly string[];
  label: string;
  children: PermissionTreeGroup[];
  leaves: PermissionDefinition[];
};

export function buildPermissionTree(perms: readonly PermissionDefinition[]): PermissionTreeGroup[] {
  const root: PermissionTreeGroup = { key: '', path: [], label: '', children: [], leaves: [] };
  const byKey = new Map([['', root]]);
  for (const perm of perms) {
    if (!perm.treePath.length) continue;
    let parent = root;
    for (const [i, label] of perm.treePath.entries()) {
      const prefix = perm.treePath.slice(0, i + 1);
      const key = prefix.join('/');
      let node = byKey.get(key);
      if (!node) {
        node = { key, path: prefix, label, children: [], leaves: [] };
        byKey.set(key, node);
        parent.children.push(node);
      }
      parent = node;
    }
    parent.leaves.push(perm);
  }
  return root.children;
}

export const groupLeafIds = (g: PermissionTreeGroup): PermissionId[] => [
  ...g.leaves.map((l) => l.id),
  ...g.children.flatMap(groupLeafIds),
];

export function filterPermissionTree(
  groups: readonly PermissionTreeGroup[],
  query: string,
): PermissionTreeGroup[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...groups];
  const walk = (g: PermissionTreeGroup): PermissionTreeGroup | null => {
    const leaves = g.leaves.filter(
      (l) => l.id.toLowerCase().includes(q) || l.label.toLowerCase().includes(q),
    );
    const children = g.children.map(walk).filter((c): c is PermissionTreeGroup => c !== null);
    return leaves.length || children.length ? { ...g, leaves, children } : null;
  };
  return groups.map(walk).filter((g): g is PermissionTreeGroup => g !== null);
}
