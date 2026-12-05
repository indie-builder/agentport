import * as C from '@agentport/core';
import { assertSafeUrl, assertServerEndpoint } from '@agentport/core/net-guard';
import type { Database } from '@agentport/db';
import { agentOutputStyles, agentRules, apiTools, repo, servers, type skills } from '@agentport/db';
import * as S from '@agentport/shared';
import { and, asc, inArray } from 'drizzle-orm';
import { MCP_JSON_INVALID_MESSAGE } from '../../http/errors.js';
import * as Z from '../../lib/package-zip.js';
import { toAgentConfigValues, unsupportedAllowedTool } from './write.js';

type ServerRow = typeof servers.$inferSelect;
type SkillRow = typeof skills.$inferSelect;
type ToolRow = typeof apiTools.$inferSelect;
type RuleRow = typeof agentRules.$inferSelect;
type StyleRow = typeof agentOutputStyles.$inferSelect;
export interface PackageResourceAuthorization {
  kind: 'server' | 'skill' | 'plugin' | 'runtime_environment';
  resourceId: string;
  ownerBusinessId: string | null;
}
type PkgAuth = { authorizeResource?: (r: PackageResourceAuthorization) => Promise<void> };
type PkgFiles = {
  files: Record<string, string>;
  slug: string;
  warnings: string[];
  executablePaths?: readonly string[];
};
const P = S.AGENT_PACKAGE_PATHS;
const L = S.AGENT_PACKAGE_LIMITS;
const SC = S.AGENT_PACKAGE_SIDECAR;
function bad(m: string, p?: string): never {
  Z.invalid(m, p);
}
function conf(m: string): never {
  C.fail('CONFLICT', m);
}
const lim = (n: number, max: number, m: string) => Z.assertLimit(n, max, m);
const cap = (n: number, max: number, m: string) => Z.assertLimit(n, max, m, 'CONFLICT');
function groupBy<T, K>(rows: readonly T[], keyOf: (r: T) => K) {
  const m = new Map<K, T[]>();
  for (const r of rows) {
    const k = keyOf(r);
    const list = m.get(k);
    if (list) list.push(r);
    else m.set(k, [r]);
  }
  return m;
}
function exportUrl(v: string) {
  try {
    const u = new URL(v);
    if (u.username || u.password) {
      u.username = '';
      u.password = '';
      return u.toString();
    }
  } catch {}
  return v;
}

const ddToken = (n: string) => `DATA_DOMAIN_${n.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_TOKEN`;
const strArgs = (a: unknown) =>
  Array.isArray(a) ? a.filter((v): v is string => typeof v === 'string') : [];
const strVal = (v: unknown) => (typeof v === 'string' ? v : '');
const selfMcp = (u: string, id: string) => `${u.replace(/\/$/, '')}${S.mcpEndpointPath(id)}`;
function managedEntry(r: Pick<ServerRow, 'id' | 'name' | 'description' | 'kind'>, selfUrl: string) {
  const url = selfMcp(selfUrl, r.id);
  const env = r.kind === 'knowledge' ? S.knowledgeTokenEnv(r.name) : ddToken(r.name);
  return {
    server: {
      name: r.name,
      description: r.description,
      kind: 'http' as const,
      url,
      secretKeys: [env],
    },
    mcp: { type: 'http' as const, url, headers: { Authorization: `Bearer \${${env}}` } },
  };
}
async function toExportedServer(
  r: ServerRow,
  key: string,
  tools: ToolRow[] | undefined,
  selfUrl: string,
): Promise<S.PackageServer> {
  if (r.kind === 'knowledge' || r.kind === 'data_domain') return managedEntry(r, selfUrl).server;
  const secretKeys = r.secretsEncrypted
    ? Object.keys(await C.decryptSecrets(r.secretsEncrypted, key)).sort()
    : [];
  const base = { name: r.name, description: r.description, secretKeys };
  if (r.kind === 'stdio')
    return {
      ...base,
      kind: 'stdio',
      command: strVal(r.config.command),
      args: strArgs(r.config.args),
    };
  const url = exportUrl(strVal(r.kind === 'generated' ? r.config.baseUrl : r.config.url));
  if (r.kind === 'http') return { ...base, kind: 'http', url };
  return {
    ...base,
    kind: 'generated',
    baseUrl: url,
    ...(tools && {
      tools: tools.map(
        ({ id: _i, serverId: _s, createdAt: _c, outputSchema: _o, method, ...t }) => ({
          ...t,
          method: method as S.ApiToolInput['method'],
        }),
      ),
    }),
  };
}
function toPreviewEntry(r: ServerRow, selfUrl: string): S.McpJsonArtifactEntry {
  if (r.kind === 'knowledge' || r.kind === 'data_domain') return managedEntry(r, selfUrl).mcp;
  if (r.kind === 'stdio')
    return { command: strVal(r.config.command), args: strArgs(r.config.args), env: {} };
  const url = r.kind === 'generated' ? selfMcp(selfUrl, r.id) : exportUrl(strVal(r.config.url));
  return { type: 'http', url, headers: {} };
}
const pRules = (rs: RuleRow[]) => rs.map(({ slug, content, globs }) => ({ slug, content, globs }));
const pStyles = (ss: StyleRow[]) =>
  ss.map(({ id: _i, agentId: _a, createdAt: _c, updatedAt: _u, ...s }) => s);
function checkTools(tools: string[], path: string) {
  const reason = unsupportedAllowedTool(tools);
  if (reason !== undefined) bad(reason, `${path}/allowedTools`);
  return tools;
}

function assertDefLimits(rules: RuleRow[], styles: StyleRow[], owner: string, path: string) {
  cap(rules.length, L.rules, `「${owner}」的规则超过 ${L.rules} 条，请减少后重试`);
  cap(
    styles.length,
    L.outputStyles,
    `「${owner}」的输出风格超过 ${L.outputStyles} 个，请减少后重试`,
  );
  for (const [label, list] of [
    ['规则', rules],
    ['输出风格', styles],
  ] as ReadonlyArray<[string, ReadonlyArray<{ slug: string }>]>) {
    Z.assertUnique(
      list,
      (e) => {
        if (!S.slugSchema.safeParse(e.slug).success)
          bad(`${owner} 的${label}必须使用合法、唯一的 slug`, `${path}/${e.slug}`);
        return e.slug;
      },
      (e) => bad(`${owner} 的${label}必须使用合法、唯一的 slug`, `${path}/${e.slug}`),
    );
  }
}

function assertSkillFiles(
  skill: string,
  files: Array<{ path: string; content: string }>,
  isExport = false,
) {
  (isExport ? cap : lim)(
    files.length,
    L.skillFiles,
    `技能「${skill}」的资源文件超过 ${L.skillFiles} 个，请减少后重试`,
  );
  for (const f of files)
    Z.parseSchemaOrFail(S.skillFileInputSchema.shape.path, f.path, (i) => ({
      message: `技能「${skill}」的资源路径「${f.path}」不合法：${i?.message ?? '路径格式不合法'}`,
      path: `.claude/skills/${skill}/${f.path}`,
    }));
  const c = S.findSkillResourcePathConflict(files.map((f) => f.path));
  if (c)
    bad(
      `技能「${skill}」的资源路径「${c.path}」冲突或占用了 SKILL.md`,
      `.claude/skills/${skill}/${c.path}`,
    );
  return files;
}

async function authAll(
  auth: PkgAuth | undefined,
  kind: PackageResourceAuthorization['kind'],
  rows: ReadonlyArray<{ id: string; ownerBusinessId: string | null }>,
) {
  if (!auth?.authorizeResource) return;
  for (const r of rows)
    await auth.authorizeResource({ kind, resourceId: r.id, ownerBusinessId: r.ownerBusinessId });
}

export async function buildAgentPackage(
  db: Database,
  key: string,
  selfUrl: string,
  row: repo.agents.AgentRow,
  auth?: PkgAuth,
): Promise<PkgFiles> {
  const children = await repo.agents.listSubAgents(db, row.id);
  const ids = [row.id, ...children.map((c) => c.id)];
  const [srvMap, skMap, rRows, sRows, workflows, hookFiles] = await Promise.all([
    repo.agents.getBoundServersByAgentIds(db, ids),
    repo.agents.getBoundSkillsByAgentIds(db, ids),
    db
      .select()
      .from(agentRules)
      .where(inArray(agentRules.agentId, ids))
      .orderBy(asc(agentRules.agentId), asc(agentRules.slug)),
    db
      .select()
      .from(agentOutputStyles)
      .where(inArray(agentOutputStyles.agentId, ids))
      .orderBy(asc(agentOutputStyles.agentId), asc(agentOutputStyles.slug)),
    row.parentId === null ? repo.agents.listWorkflows(db, row.id) : Promise.resolve([]),
    repo.agents.listHookFiles(db, row.id),
  ]);
  const rulesMap = groupBy(rRows, (r) => r.agentId);
  const stylesMap = groupBy(sRows, (s) => s.agentId);
  const rootServers = srvMap.get(row.id) ?? [];
  const rootSkills = skMap.get(row.id) ?? [];
  const allServers = C.unionById([rootServers, ...children.map((c) => srvMap.get(c.id) ?? [])]);
  const allSkills = C.unionById([rootSkills, ...children.map((c) => skMap.get(c.id) ?? [])]);

  cap(
    children.length,
    L.subAgents,
    `该智能体有 ${children.length} 个子智能体，超过导出上限 ${L.subAgents} 个；请先减少子智能体`,
  );
  cap(
    allServers.length,
    L.resources,
    `导出包含 ${allServers.length} 个 Server，超过上限 ${L.resources}；请先减少绑定`,
  );
  cap(
    allSkills.length,
    L.resources,
    `导出包含 ${allSkills.length} 个技能，超过上限 ${L.resources}；请先减少绑定`,
  );
  cap(
    workflows.length,
    L.workflows,
    `该智能体有 ${workflows.length} 个工作流，超过导出上限 ${L.workflows} 个；请先减少工作流`,
  );
  cap(
    hookFiles.length,
    L.hookFiles,
    `该智能体有 ${hookFiles.length} 个 hook 脚本，超过导出上限 ${L.hookFiles} 个；请先减少脚本`,
  );
  await authAll(auth, 'server', allServers);
  await authAll(auth, 'skill', allSkills);

  const skillFiles = await repo.servers.getSkillFilesBySkillIds(
    db,
    allSkills.map((s) => s.id),
  );
  const withFiles = (sk: SkillRow): C.WorkspaceSkill => ({
    ...repo.servers.toSkillDefinition(sk),
    files: skillFiles.get(sk.id) ?? [],
  });
  const rootRules = rulesMap.get(row.id) ?? [];
  const rootStyles = stylesMap.get(row.id) ?? [];
  assertDefLimits(rootRules, rootStyles, row.slug, '');
  for (const c of children)
    assertDefLimits(
      rulesMap.get(c.id) ?? [],
      stylesMap.get(c.id) ?? [],
      c.slug,
      `${P.agentsDir}${c.slug}.md`,
    );
  for (const sk of allSkills) assertSkillFiles(sk.slug, skillFiles.get(sk.id) ?? [], true);

  const srvEntries = allServers.map((s) => ({ name: s.name, entry: toPreviewEntry(s, selfUrl) }));
  const selStyle = rootStyles.find((s) => s.isSelected)?.slug ?? null;
  const ws = C.renderWorkspace(
    C.toWorkspaceInput({
      agent: { ...row, serverNames: rootServers.map((s) => s.name) },
      servers: srvEntries,
      skills: rootSkills.map(withFiles),
      subAgents: children.map((c) => ({
        ...c,
        serverNames: (srvMap.get(c.id) ?? []).map((s) => s.name),
        skills: (skMap.get(c.id) ?? []).map(withFiles),
      })),
      rules: pRules(rootRules),
      outputStyles: pStyles(rootStyles),
      selectedOutputStyle: selStyle,
    }),
  );
  const files: Record<string, string> = {
    [P.claudeMd]: ws.claudeMd,
    [P.mcpJson]: ws.mcpJson,
    [P.settings]: `${JSON.stringify(
      {
        env: S.PORTABLE_TODO_ENV,
        ...(selStyle ? { outputStyle: selStyle } : {}),
        ...(row.hooksEnabled && row.hooksConfig ? { hooks: row.hooksConfig } : {}),
      },
      null,
      2,
    )}\n`,
  };
  for (const r of rootRules) files[`${P.rulesDir}${r.slug}.md`] = C.renderRuleMd(r);
  for (const s of rootStyles) files[`${P.outputStylesDir}${s.slug}.md`] = C.renderOutputStyleMd(s);
  for (const w of workflows) files[`${P.workflowsDir}${w.slug}.js`] = w.content;
  const executablePaths: string[] = [];
  for (const f of hookFiles) {
    const p = `${P.hooksDir}${f.path}`;
    files[p] = f.content;
    if (f.executable) executablePaths.push(p);
  }
  for (const sk of allSkills) {
    const base = `${P.skillsDir}${sk.slug}/`;
    files[`${base}SKILL.md`] = C.renderSkillMd(withFiles(sk));
    for (const f of skillFiles.get(sk.id) ?? []) files[`${base}${f.path}`] = f.content;
  }
  for (const c of children)
    files[`${P.agentsDir}${c.slug}.md`] = C.renderSubAgentMd({
      agent: C.toWorkspaceAgent({ ...c, serverNames: (srvMap.get(c.id) ?? []).map((s) => s.name) }),
      servers: srvEntries,
      skills: (skMap.get(c.id) ?? []).map(withFiles),
    });

  const genIds = allServers.filter((s) => s.kind === 'generated').map((s) => s.id);
  const toolsBySrv = groupBy(
    genIds.length
      ? await db
          .select()
          .from(apiTools)
          .where(inArray(apiTools.serverId, genIds))
          .orderBy(asc(apiTools.createdAt), asc(apiTools.id))
      : [],
    (t) => t.serverId,
  );
  const env = row.runtimeEnvironmentId
    ? await repo.platform.getRuntimeEnvironmentRow(db, row.runtimeEnvironmentId)
    : null;
  if (row.runtimeEnvironmentId && !env)
    conf('该专家绑定的运行环境已不存在，无法导出；请重新选择运行环境');
  if (env) await authAll(auth, 'runtime_environment', [env]);

  const sidecar = Z.parseSchemaOrFail(
    S.agentPackageSidecarSchema,
    {
      version: S.AGENT_PACKAGE_SIDECAR_VERSION,
      agent: {
        ...pick(row, [...AGENT_KEYS, ...AGENT_KEYS2]),
        maxBudgetUsd: Number(row.maxBudgetUsd),
        monthlyBudgetUsd: row.monthlyBudgetUsd === null ? null : Number(row.monthlyBudgetUsd),
        budgetAlertRatio: Number(row.budgetAlertRatio),
        effort: row.effort ?? undefined,
        serverNames: rootServers.map((s) => s.name),
        skillSlugs: rootSkills.map((s) => s.slug),
        ...(env ? { runtimeEnvironmentName: env.name } : {}),
      },
      servers: await Promise.all(
        allServers.map((s) =>
          toExportedServer(
            s,
            key,
            s.kind === 'generated' ? (toolsBySrv.get(s.id) ?? []) : undefined,
            selfUrl,
          ),
        ),
      ),
      subAgents: children.map((c) => ({
        ...pick(c, SUB_KEYS),
        maxBudgetUsd: Number(c.maxBudgetUsd),
        rules: pRules(rulesMap.get(c.id) ?? []),
        outputStyles: pStyles(stylesMap.get(c.id) ?? []),
      })),
    },
    (i) => ({
      message: `智能体定义无法导出：${i?.message ?? '字段不合法'}`,
      path: i?.path.map(String).join('/'),
    }),
  );
  files[SC] = `${JSON.stringify(sidecar, null, 2)}\n`;

  const bound = (await repo.servers.listAgentPluginBindingInputs(db, [row.id])).get(row.id) ?? [];
  if (auth?.authorizeResource)
    for (const b of bound) {
      const pl = await repo.servers.getPlugin(db, b.pluginId);
      if (pl) await authAll(auth, 'plugin', [pl]);
    }
  return {
    files,
    slug: row.slug,
    warnings: bound.length
      ? [
          `该专家绑定了 ${bound.length} 个插件，插件代码不随专家包导出；导入后需要在本机插件库重新绑定`,
        ]
      : [],
    executablePaths,
  };
}

export async function packAgentPackage(pkg: PkgFiles): Promise<Buffer> {
  const bytes = Object.values(pkg.files).reduce((t, c) => t + Buffer.byteLength(c, 'utf8'), 0);
  cap(
    bytes,
    S.AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES,
    '专家包解压后超过 4 MiB，请减少提示词、技能或工具定义后重试',
  );
  const execs = new Set(pkg.executablePaths);
  const body = Z.encodePackageEntries(
    Object.entries(pkg.files).map(([path, content]) => ({
      path,
      content,
      executable: execs.has(path),
    })),
  );
  return Z.packZipVerified(body, {
    maxBytes: S.AGENT_PACKAGE_MAX_BYTES,
    overMsg: '专家包超过 1 MiB，请减少提示词、技能或工具定义后重试',
    verifyPrefix: '专家包无法通过导入校验：',
    decodeText: true,
  });
}

const EXACT_PATHS = new Set<string>([P.claudeMd, P.mcpJson, P.settings, SC]);
const isKnownPath = (p: string) =>
  EXACT_PATHS.has(p) ||
  [P.agentsDir, P.rulesDir, P.outputStylesDir].some(
    (d) => p.startsWith(d) && /^[^/]+\.md$/.test(p.slice(d.length)),
  ) ||
  (p.startsWith(P.skillsDir) &&
    p.slice(P.skillsDir.length).split('/').length >= 2 &&
    Boolean(p.slice(P.skillsDir.length).split('/')[0])) ||
  (p.startsWith(P.workflowsDir) && /^[^/]+\.js$/.test(p.slice(P.workflowsDir.length))) ||
  (p.startsWith(P.hooksDir) &&
    S.agentHookFilePathSchema.safeParse(p.slice(P.hooksDir.length)).success);
const pick = <T extends Record<string, unknown>, K extends keyof T>(o: T, ks: readonly K[]) =>
  Object.fromEntries(ks.map((k) => [k, o[k]])) as Pick<T, K>;
const AGENT_KEYS = ['slug', 'name', 'role', 'description', 'model', 'allowedTools'] as const;
const AGENT_KEYS2 = [
  'disallowedTools',
  'permissionMode',
  'uiFormat',
  'maxTurns',
  'timeoutMs',
  'enabled',
] as const;
const SUB_KEYS = [
  'slug',
  'enabled',
  'allowedTools',
  'disallowedTools',
  'permissionMode',
  'timeoutMs',
] as const;
const listDir = (files: Map<string, string>, pre: string, ext: string) =>
  [...files]
    .filter(([p]) => p.startsWith(pre) && p.endsWith(ext) && !p.slice(pre.length).includes('/'))
    .map(([path, content]) => ({ slug: path.slice(pre.length, -ext.length), path, content }))
    .sort((a, b) => a.slug.localeCompare(b.slug));
const uniqSlugs = (es: ReadonlyArray<{ slug: string }>, label: string, path: string) =>
  Z.assertUnique(
    es,
    (e) => e.slug,
    (e) => bad(`${label}「${e.slug}」重复`, path),
  );
function checkRefs(refs: string[], known: Set<string>, label: string, path: string) {
  Z.assertUnique(
    refs,
    (v) => v,
    (v) => bad(`「${v}」被重复引用`, path),
  );
  for (const v of refs) if (!known.has(v)) bad(`引用的「${v}」不在包内的 ${label} 中`, path);
}
const parseSidecar = (raw: unknown): S.AgentPackageSidecar =>
  Z.parseSchemaOrFail(S.agentPackageSidecarSchema, raw, (i) => ({
    message: `${SC} 不合法：${i?.message ?? '字段校验失败'}`,
    path: `${SC}/${(i?.path ?? []).map(String).join('/')}`,
  }));
function readSettings(text: string | undefined) {
  if (text === undefined) return { outputStyle: null, hooks: null };
  const raw = Z.parseJsonStrict(text, '.claude/settings.json 不是合法 JSON', P.settings);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    bad('.claude/settings.json 顶层必须是对象', P.settings);
  if (Object.keys(raw).some((k) => k !== 'outputStyle' && k !== 'env' && k !== 'hooks'))
    bad('.claude/settings.json 含平台不支持的配置项', P.settings);
  const rec = raw as Record<string, unknown>;
  if (rec.outputStyle !== undefined && typeof rec.outputStyle !== 'string')
    bad('.claude/settings.json 的 outputStyle 必须是字符串', `${P.settings}/outputStyle`);
  const hooks = Z.parseSchemaOrFail(S.agentHooksConfigSchema, rec.hooks, () => ({
    message: '.claude/settings.json 的 hooks 配置无效或超过大小上限',
    path: `${P.settings}/hooks`,
  }));
  return { outputStyle: typeof rec.outputStyle === 'string' ? rec.outputStyle : null, hooks };
}
function parseSlugDir<T extends { slug: string }>(
  files: Map<string, string>,
  pre: string,
  ext: string,
  label: string,
  limit: number,
  unit: string,
  fn: (c: string, s: string, p: string) => T,
) {
  const listed = listDir(files, pre, ext);
  for (const f of listed)
    if (!S.slugSchema.safeParse(f.slug).success)
      bad(`${label}文件名「${f.slug}」必须是合法 slug`, f.path);
  const items = listed.map((f) => fn(f.content, f.slug, f.path));
  uniqSlugs(items, label, pre);
  lim(items.length, limit, `${label}超过 ${limit} ${unit}，请减少后重试`);
  return items;
}
const CHILD_DEFAULTS = {
  role: '通用助手',
  pluginBindings: [],
  uiFormat: 'markdown' as const,
  monthlyBudgetUsd: null,
  budgetAlertRatio: 0.8,
  visibility: 'private' as const,
  tags: [],
};

export function parseAgentPackage(
  files: Map<string, string>,
  opts: { slug?: string; name?: string; executables?: ReadonlyMap<string, boolean> },
) {
  for (const p of files.keys()) if (!isKnownPath(p)) bad(`包内包含平台不支持的路径「${p}」`, p);
  const claudeMd = files.get(P.claudeMd);
  if (claudeMd === undefined) bad('专家包缺少根 CLAUDE.md；它承载智能体的系统提示', P.claudeMd);
  const claude = C.parseClaudeMd(claudeMd);

  const scText = files.get(SC);
  let sidecar: S.AgentPackageSidecar;
  if (scText === undefined) {
    const mcp = files.get(P.mcpJson);
    if (mcp !== undefined) {
      const m = Z.parseJsonStrict(mcp, MCP_JSON_INVALID_MESSAGE, P.mcpJson);
      const srv =
        typeof m === 'object' && m !== null ? (m as { mcpServers?: unknown }).mcpServers : null;
      if (typeof srv === 'object' && srv !== null && Object.keys(srv).length)
        bad(
          '目录包含 MCP 配置；连接器绑定与凭据属于平台元数据，请附带 agentport.json 或先在平台创建连接器',
          P.mcpJson,
        );
    }
    const rawSlug = opts.slug ?? claude.name;
    if (!S.slugSchema.safeParse(rawSlug).success)
      bad('没有 sidecar 时 slug 必须由 ?slug= 提供，或 CLAUDE.md 首行本身就是合法 slug', 'slug');
    sidecar = parseSidecar({
      version: S.AGENT_PACKAGE_SIDECAR_VERSION,
      agent: { slug: rawSlug, name: opts.name ?? claude.name },
    });
  } else sidecar = parseSidecar(Z.parseJsonStrict(scText, `${SC} 不是合法 JSON`, SC));

  const rules = parseSlugDir(files, P.rulesDir, '.md', '规则', L.rules, '条', C.parseRuleMd);
  const settings = readSettings(files.get(P.settings));
  const hookFiles = [...files]
    .filter(([p]) => p.startsWith(P.hooksDir))
    .map(([path, content]) =>
      Z.parseSchemaOrFail(
        S.agentHookFileInputSchema,
        {
          path: path.slice(P.hooksDir.length),
          content,
          executable: opts.executables?.get(path) ?? false,
        },
        (i) => ({ message: `hook 脚本不合法：${i?.message ?? '字段校验失败'}`, path }),
      ),
    )
    .sort((a, b) => a.path.localeCompare(b.path));
  lim(hookFiles.length, L.hookFiles, `hook 脚本超过 ${L.hookFiles} 个，请减少后重试`);

  const styleBodies = parseSlugDir(
    files,
    P.outputStylesDir,
    '.md',
    '输出风格',
    L.outputStyles,
    '个',
    C.parseOutputStyleMd,
  );
  if (settings.outputStyle && !styleBodies.some((s) => s.slug === settings.outputStyle))
    bad(`.claude/settings.json 引用的输出风格「${settings.outputStyle}」不存在`, P.settings);
  const styles = styleBodies.map((s) => ({ ...s, isSelected: s.slug === settings.outputStyle }));
  const workflows = parseSlugDir(
    files,
    P.workflowsDir,
    '.js',
    '工作流',
    L.workflows,
    '个',
    (c, slug) => ({ slug, ...C.parseWorkflowMeta(c), content: c }),
  );
  const skDirs = groupBy(
    [...files]
      .filter(([p]) => p.startsWith(P.skillsDir))
      .map(([p, content]) => {
        const [slug = '', ...rest] = p.slice(P.skillsDir.length).split('/');
        return { slug, path: rest.join('/'), content };
      }),
    (e) => e.slug,
  );
  const skillList = [...skDirs]
    .map(([slug, list]) => {
      const md = list.find((e) => e.path === 'SKILL.md')?.content;
      if (md === undefined) bad(`技能「${slug}」缺少 SKILL.md`, `${P.skillsDir}${slug}/SKILL.md`);
      const res = list
        .filter((e) => e.path !== 'SKILL.md')
        .map(({ path, content }) => ({ path, content }))
        .sort((a, b) => a.path.localeCompare(b.path));
      return { ...C.parseSkillMd(md, { slug }).skill, files: assertSkillFiles(slug, res) };
    })
    .sort((a, b) => a.slug.localeCompare(b.slug));
  lim(skillList.length, L.resources, `技能数量超过 ${L.resources} 个`);

  const srvNames = Z.assertUnique(
    sidecar.servers,
    (s) => s.name,
    () => bad('sidecar 中 Server 名称重复', `${SC}/servers`),
  );
  const skSlugs = new Set(skillList.map((s) => s.slug));
  checkRefs(sidecar.agent.serverNames, srvNames, 'servers', `${SC}/agent`);
  checkRefs(sidecar.agent.skillSlugs, skSlugs, 'skills', `${SC}/agent`);

  const childFiles = listDir(files, P.agentsDir, '.md');
  lim(childFiles.length, L.subAgents, `子智能体超过 ${L.subAgents} 个`);
  const scChildren = new Map(sidecar.subAgents.map((c) => [c.slug, c]));
  const children = childFiles.map((f) => {
    const { effort, mcpServers, skills: cSkills, ...p } = C.parseChildAgentMd(f.content, f.path);
    if (p.slug !== f.slug) bad('子智能体文件名必须与 frontmatter 的 name 一致', f.path);
    checkRefs(cSkills, skSlugs, 'skills', f.path);
    checkRefs(mcpServers, srvNames, 'servers', f.path);
    const meta = scChildren.get(p.slug);
    uniqSlugs(meta?.rules ?? [], '子定义规则', `${SC}/subAgents`);
    uniqSlugs(meta?.outputStyles ?? [], '子定义输出风格', `${SC}/subAgents`);
    if ((meta?.outputStyles ?? []).filter((s) => s.isSelected).length > 1)
      bad('子定义最多只能选中一个输出风格', `${SC}/subAgents`);
    return {
      input: {
        ...CHILD_DEFAULTS,
        ...p,
        allowedTools: checkTools(meta?.allowedTools ?? [], `${SC}/subAgents`),
        permissionMode: meta?.permissionMode ?? 'default',
        maxBudgetUsd: meta?.maxBudgetUsd ?? 2,
        timeoutMs: meta?.timeoutMs ?? 600000,
        ...(effort === undefined ? {} : { effort }),
        enabled: meta?.enabled ?? true,
      },
      serverNames: mcpServers,
      skillSlugs: cSkills,
      rules: meta?.rules ?? [],
      outputStyles: meta?.outputStyles ?? [],
    };
  });
  uniqSlugs(
    children.map((c) => c.input),
    '子智能体',
    P.agentsDir,
  );
  for (const c of sidecar.subAgents)
    if (!childFiles.some((f) => f.slug === c.slug))
      bad(`sidecar 引用的子智能体「${c.slug}」缺少子定义文件`, `${P.agentsDir}${c.slug}.md`);

  return {
    agent: {
      input: {
        ...sidecar.agent,
        slug: opts.slug ?? sidecar.agent.slug,
        name: opts.name ?? sidecar.agent.name,
        systemPrompt: claude.systemPrompt,
        allowedTools: checkTools(sidecar.agent.allowedTools, `${SC}/agent`),
        pluginBindings: [],
        visibility: 'private' as const,
        tags: [],
      },
      serverNames: sidecar.agent.serverNames,
      skillSlugs: sidecar.agent.skillSlugs,
    },
    servers: sidecar.servers,
    children,
    skills: skillList,
    workflows,
    rules,
    styles,
    hooks: { config: settings.hooks, files: hookFiles },
    ...(sidecar.agent.runtimeEnvironmentName === undefined
      ? {}
      : { runtimeEnvironmentName: sidecar.agent.runtimeEnvironmentName }),
  };
}

export async function importAgentPackage(
  db: Database,
  parsed: ReturnType<typeof parseAgentPackage>,
  opts: {
    nodeEnv: string;
    selfUrl: string;
    businessId: string;
    privateHostAllowlist?: string | undefined;
    runtimeEnvironmentId?: string | undefined;
  },
  auth?: PkgAuth,
) {
  let rtId: string | null = null;
  if (opts.runtimeEnvironmentId !== undefined || parsed.runtimeEnvironmentName !== undefined) {
    const env =
      opts.runtimeEnvironmentId !== undefined
        ? await repo.platform.getRuntimeEnvironment(db, opts.runtimeEnvironmentId)
        : await repo.platform.getRuntimeEnvironmentByName(db, parsed.runtimeEnvironmentName ?? '');
    if (!env)
      C.fail(
        'INVALID_REFERENCE',
        opts.runtimeEnvironmentId !== undefined
          ? '导入时选择的运行环境不存在，请刷新后重新选择'
          : `导入包绑定的运行环境「${parsed.runtimeEnvironmentName}」在本机不存在；请先创建同名环境，或选择目标环境后重试`,
      );
    if ((await repo.platform.resolveOnlineRuntimeEnvironment(db, env.id)) === null)
      C.fail(
        'INVALID_REFERENCE',
        `运行环境「${env.name}」还没有可用的线上版本；请先完成构建并发布后再导入`,
      );
    rtId = env.id;
    if (auth?.authorizeResource) {
      const row = await repo.platform.getRuntimeEnvironmentRow(db, rtId);
      if (row) await authAll(auth, 'runtime_environment', [row]);
    }
  }

  const srvEntries = parsed.servers.map((e) => {
    const b = { name: e.name, description: e.description };
    const input: S.ServerInput =
      e.kind === 'stdio'
        ? { ...b, kind: 'stdio', command: e.command, args: e.args, env: {} }
        : e.kind === 'http'
          ? { ...b, kind: 'http', url: e.url, headers: {} }
          : { ...b, kind: 'generated', baseUrl: e.baseUrl, headers: {} };
    return {
      input,
      tools: e.kind === 'generated' ? e.tools : undefined,
      secretKeys: e.secretKeys,
      knowledge: e.kind === 'http' && e.secretKeys.includes(S.knowledgeTokenEnv(e.name)),
      dataDomain: e.kind === 'http' && e.secretKeys.includes(ddToken(e.name)),
    };
  });
  const known = new Map<string, string>();
  const managed = srvEntries.filter((e) => e.knowledge || e.dataDomain).map((e) => e.input.name);
  if (managed.length) {
    const rows = await db
      .select({ id: servers.id, name: servers.name, kind: servers.kind })
      .from(servers)
      .where(
        and(inArray(servers.name, managed), inArray(servers.kind, ['knowledge', 'data_domain'])),
      );
    for (const r of rows) known.set(`${r.kind}:${r.name}`, selfMcp(opts.selfUrl, r.id));
  }
  for (const { input, knowledge, dataDomain } of srvEntries) {
    if (
      input.kind === 'http' &&
      ((knowledge && known.get(`knowledge:${input.name}`) === input.url) ||
        (dataDomain && known.get(`data_domain:${input.name}`) === input.url))
    )
      continue;
    if (input.kind === 'http') await assertSafeUrl(input.url, opts.nodeEnv);
    else if (input.kind === 'generated')
      await assertServerEndpoint(input.baseUrl, {
        nodeEnv: opts.nodeEnv,
        allowlist: opts.privateHostAllowlist ?? '',
      });
  }

  const created = await repo.agents.importAgentPackage(
    db,
    {
      businessId: opts.businessId,
      agent: {
        slug: parsed.agent.input.slug,
        values: toAgentConfigValues({ ...parsed.agent.input, runtimeEnvironmentId: rtId }),
        serverNames: parsed.agent.serverNames,
        skillSlugs: parsed.agent.skillSlugs,
      },
      servers: srvEntries,
      skills: parsed.skills,
      rules: parsed.rules,
      styles: parsed.styles,
      workflows: parsed.workflows,
      hooks: parsed.hooks,
      children: parsed.children.map(({ input, ...c }) => ({
        ...c,
        slug: input.slug,
        values: toAgentConfigValues({ ...input, runtimeEnvironmentId: null }),
      })),
    },
    auth?.authorizeResource,
  );
  const sum = <T>(xs: T[], fn: (x: T) => number) => xs.reduce((n, x) => n + fn(x), 0);
  return {
    ...created,
    counts: {
      servers: srvEntries.length,
      skills: parsed.skills.length,
      files: sum(parsed.skills, (s) => s.files.length),
      workflows: parsed.workflows.length,
      rules: parsed.rules.length + sum(parsed.children, (c) => c.rules.length),
      outputStyles: parsed.styles.length + sum(parsed.children, (c) => c.outputStyles.length),
      hookFiles: parsed.hooks.files.length,
      subAgents: created.createdSubAgents.length,
    },
  };
}
