import * as core from '@agentport/core';
import { assertSafeUrl, assertServerEndpoint } from '@agentport/core/net-guard';
import type { Database } from '@agentport/db';
import { repo, servers } from '@agentport/db';
import * as sp from '@agentport/shared';
import { and, inArray } from 'drizzle-orm';
import { MCP_JSON_INVALID_MESSAGE } from '../../http/errors.js';
import {
  assertLimit,
  assertSkillResourcePaths,
  checkAllowedTools,
  dataDomainTokenEnv,
  type PackageAuthorization,
} from './package.js';
import { type AgentConfigInput, toAgentConfigValues } from './shared.js';

const P = sp.AGENT_PACKAGE_PATHS;
const L = sp.AGENT_PACKAGE_LIMITS;
const S = sp.AGENT_PACKAGE_SIDECAR;
const ROOT_FILES = new Set<string>([P.claudeMd, P.mcpJson, P.settings, S]);
const MD_DIRS = [P.agentsDir, P.rulesDir, P.outputStylesDir] as const;

function bad(msg: string, path: string): never {
  core.fail('INVALID_INPUT', msg, { path });
}

function isKnownPath(path: string) {
  if (
    ROOT_FILES.has(path) ||
    MD_DIRS.some((p) => path.startsWith(p) && /^[^/]+\.md$/.test(path.slice(p.length)))
  )
    return true;
  if (path.startsWith(P.skillsDir)) {
    const rest = path.slice(P.skillsDir.length).split('/');
    return rest.length >= 2 && Boolean(rest[0]);
  }
  if (path.startsWith(P.workflowsDir)) return /^[^/]+\.js$/.test(path.slice(P.workflowsDir.length));
  return (
    path.startsWith(P.hooksDir) &&
    sp.agentHookFilePathSchema.safeParse(path.slice(P.hooksDir.length)).success
  );
}

const listMd = (files: Map<string, string>, prefix: string) =>
  [...files]
    .filter(([path]) => path.startsWith(prefix))
    .map(([path, content]) => ({ name: path.slice(prefix.length), path, content }))
    .filter((e) => e.name.endsWith('.md') && !e.name.includes('/'))
    .map((e) => ({ slug: e.name.slice(0, -3), path: e.path, content: e.content }))
    .sort((a, b) => a.slug.localeCompare(b.slug));

function dupSlugs(entries: Array<{ slug: string }>, label: string, path: string) {
  const seen = new Set<string>();
  for (const { slug } of entries) {
    if (seen.has(slug)) bad(`${label}「${slug}」重复`, path);
    seen.add(slug);
  }
}

function checkRefs(refs: string[], known: Set<string>, label: string, path: string) {
  const seen = new Set<string>();
  for (const v of refs) {
    if (seen.has(v)) bad(`「${v}」被重复引用`, path);
    seen.add(v);
    if (!known.has(v)) bad(`引用的「${v}」不在包内的 ${label} 中`, path);
  }
}

function parseJson(text: string, msg: string, path: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return bad(msg, path);
  }
}

function parseSidecar(raw: unknown) {
  const parsed = sp.agentPackageSidecarSchema.safeParse(raw);
  if (!parsed.success) {
    const i = parsed.error.issues[0];
    bad(
      `${S} 不合法：${i?.message ?? '字段校验失败'}`,
      `${S}/${(i?.path ?? []).map(String).join('/')}`,
    );
  }
  return parsed.data;
}

function parseSluggedMd<T extends { slug: string }>(
  files: Map<string, string>,
  prefix: string,
  label: string,
  max: number,
  parse: (c: string, slug: string, path: string) => T,
) {
  const entries = listMd(files, prefix);
  for (const f of entries)
    if (!sp.slugSchema.safeParse(f.slug).success)
      bad(`${label}文件名「${f.slug}」必须是合法 slug`, f.path);
  const items = entries.map((f) => parse(f.content, f.slug, f.path));
  dupSlugs(items, label, prefix);
  assertLimit(
    items.length,
    max,
    `${label}超过 ${max} ${label === '规则' ? '条' : '个'}，请减少后重试`,
  );
  return items;
}

function readSettings(settings: string | undefined) {
  if (settings === undefined) return { outputStyle: null, hooks: null };
  const raw = parseJson(settings, '.claude/settings.json 不是合法 JSON', P.settings);
  if (typeof raw !== 'object' || !raw || Array.isArray(raw))
    bad('.claude/settings.json 顶层必须是对象', P.settings);
  if (Object.keys(raw).some((k) => k !== 'outputStyle' && k !== 'env' && k !== 'hooks'))
    bad('.claude/settings.json 含平台不支持的配置项', P.settings);
  const rec = raw as Record<string, unknown>;
  if (rec.outputStyle !== undefined && typeof rec.outputStyle !== 'string')
    bad('.claude/settings.json 的 outputStyle 必须是字符串', `${P.settings}/outputStyle`);
  const hooks = sp.agentHooksConfigSchema.safeParse(rec.hooks);
  if (!hooks.success)
    bad('.claude/settings.json 的 hooks 配置无效或超过大小上限', `${P.settings}/hooks`);
  return {
    outputStyle: typeof rec.outputStyle === 'string' ? rec.outputStyle : null,
    hooks: hooks.data,
  };
}

type BaseInput = Pick<
  AgentConfigInput,
  | 'name'
  | 'description'
  | 'model'
  | 'systemPrompt'
  | 'allowedTools'
  | 'disallowedTools'
  | 'maxTurns'
  | 'effort'
> &
  Partial<AgentConfigInput> & { slug: string };

const makeAgentInput = ({ effort, ...f }: BaseInput) => ({
  role: '通用助手',
  permissionMode: 'default' as const,
  uiFormat: 'markdown' as const,
  maxBudgetUsd: 2,
  monthlyBudgetUsd: null,
  budgetAlertRatio: 0.8,
  timeoutMs: 600_000,
  enabled: true,
  ...f,
  ...(effort === undefined ? {} : { effort }),
  pluginBindings: [] as never[],
  visibility: 'private' as const,
  tags: [] as string[],
});

export function parseAgentPackage(
  files: Map<string, string>,
  opts: { slug?: string; name?: string; executables?: ReadonlyMap<string, boolean> },
) {
  for (const path of files.keys())
    if (!isKnownPath(path)) bad(`包内包含平台不支持的路径「${path}」`, path);
  const claudeMd = files.get(P.claudeMd);
  if (claudeMd === undefined) bad('专家包缺少根 CLAUDE.md；它承载智能体的系统提示', P.claudeMd);
  const parsedClaude = core.parseClaudeMd(claudeMd);
  const sidecarText = files.get(S);
  let sidecar: ReturnType<typeof parseSidecar>;
  if (sidecarText === undefined) {
    const mcpJson = files.get(P.mcpJson);
    if (mcpJson !== undefined) {
      const parsedMcp = parseJson(mcpJson, MCP_JSON_INVALID_MESSAGE, P.mcpJson);
      const mcpServers =
        typeof parsedMcp === 'object' && parsedMcp
          ? (parsedMcp as { mcpServers?: unknown }).mcpServers
          : undefined;
      if (typeof mcpServers === 'object' && mcpServers && Object.keys(mcpServers).length > 0)
        bad(
          '目录包含 MCP 配置；连接器绑定与凭据属于平台元数据，请附带 agentport.json 或先在平台创建连接器',
          P.mcpJson,
        );
    }
    const rawSlug = opts.slug ?? parsedClaude.name;
    if (!sp.slugSchema.safeParse(rawSlug).success)
      bad('没有 sidecar 时 slug 必须由 ?slug= 提供，或 CLAUDE.md 首行本身就是合法 slug', 'slug');
    sidecar = parseSidecar({
      version: sp.AGENT_PACKAGE_SIDECAR_VERSION,
      agent: { slug: rawSlug, name: opts.name ?? parsedClaude.name },
    });
  } else sidecar = parseSidecar(parseJson(sidecarText, `${S} 不是合法 JSON`, S));

  const rules = parseSluggedMd(files, P.rulesDir, '规则', L.rules, core.parseRuleMd);
  const portable = readSettings(files.get(P.settings));
  const hookFiles = [...files]
    .filter(([path]) => path.startsWith(P.hooksDir))
    .map(([path, content]) => {
      const p = sp.agentHookFileInputSchema.safeParse({
        path: path.slice(P.hooksDir.length),
        content,
        executable: opts.executables?.get(path) ?? false,
      });
      if (!p.success) bad(`hook 脚本不合法：${p.error.issues[0]?.message ?? '字段校验失败'}`, path);
      return p.data;
    })
    .sort((a, b) => a.path.localeCompare(b.path));
  assertLimit(hookFiles.length, L.hookFiles, `hook 脚本超过 ${L.hookFiles} 个，请减少后重试`);
  const styleBodies = parseSluggedMd(
    files,
    P.outputStylesDir,
    '输出风格',
    L.outputStyles,
    core.parseOutputStyleMd,
  );
  const styles = styleBodies.map((s) => ({ ...s, isSelected: s.slug === portable.outputStyle }));
  if (portable.outputStyle !== null && !styleBodies.some((s) => s.slug === portable.outputStyle))
    bad(`.claude/settings.json 引用的输出风格「${portable.outputStyle}」不存在`, P.settings);
  const workflowList = [...files]
    .filter(([path]) => path.startsWith(P.workflowsDir))
    .map(([path, content]) => {
      const slug = path.slice(P.workflowsDir.length).replace(/\.js$/, '');
      if (!sp.slugSchema.safeParse(slug).success)
        bad(`工作流文件名「${slug}」必须是合法 slug`, path);
      return { slug, ...core.parseWorkflowMeta(content), content };
    })
    .sort((a, b) => a.slug.localeCompare(b.slug));
  dupSlugs(workflowList, '工作流', P.workflowsDir);
  assertLimit(workflowList.length, L.workflows, `工作流超过 ${L.workflows} 个，请减少后重试`);

  const skillDirs = new Map<string, Map<string, string>>();
  for (const [path, content] of files) {
    if (!path.startsWith(P.skillsDir)) continue;
    const [slug = '', ...rest] = path.slice(P.skillsDir.length).split('/');
    const entries = skillDirs.get(slug) ?? new Map<string, string>();
    entries.set(rest.join('/'), content);
    skillDirs.set(slug, entries);
  }
  const skillList = [...skillDirs]
    .map(([slug, entries]) => {
      const skillMd = entries.get('SKILL.md');
      if (skillMd === undefined)
        bad(`技能「${slug}」缺少 SKILL.md`, `${P.skillsDir}${slug}/SKILL.md`);
      const res = [...entries]
        .filter(([p]) => p !== 'SKILL.md')
        .map(([path, content]) => ({ path, content }))
        .sort((a, b) => a.path.localeCompare(b.path));
      return {
        ...core.parseSkillMd(skillMd, { slug }).skill,
        files: assertSkillResourcePaths(slug, res),
      };
    })
    .sort((a, b) => a.slug.localeCompare(b.slug));
  assertLimit(skillList.length, L.resources, `技能数量超过 ${L.resources} 个`);

  const serverNames = new Set(sidecar.servers.map((s) => s.name));
  if (serverNames.size !== sidecar.servers.length)
    bad('sidecar 中 Server 名称重复', `${S}/servers`);
  const skillSlugs = new Set(skillList.map((s) => s.slug));
  checkRefs(sidecar.agent.serverNames, serverNames, 'servers', `${S}/agent`);
  checkRefs(sidecar.agent.skillSlugs, skillSlugs, 'skills', `${S}/agent`);
  const childFiles = listMd(files, P.agentsDir);
  assertLimit(childFiles.length, L.subAgents, `子智能体超过 ${L.subAgents} 个`);
  const sidecarChildren = new Map(sidecar.subAgents.map((c) => [c.slug, c]));
  const children = childFiles.map((file) => {
    const p = core.parseChildAgentMd(file.content, file.path);
    if (p.slug !== file.slug) bad('子智能体文件名必须与 frontmatter 的 name 一致', file.path);
    checkRefs(p.skills, skillSlugs, 'skills', file.path);
    checkRefs(p.mcpServers, serverNames, 'servers', file.path);
    const meta = sidecarChildren.get(p.slug);
    dupSlugs(meta?.rules ?? [], '子定义规则', `${S}/subAgents`);
    dupSlugs(meta?.outputStyles ?? [], '子定义输出风格', `${S}/subAgents`);
    if ((meta?.outputStyles ?? []).filter((s) => s.isSelected).length > 1)
      bad('子定义最多只能选中一个输出风格', `${S}/subAgents`);
    return {
      input: makeAgentInput({
        slug: p.slug,
        name: p.name,
        description: p.description,
        model: p.model,
        systemPrompt: p.systemPrompt,
        allowedTools: checkAllowedTools(meta?.allowedTools ?? [], `${S}/subAgents`),
        disallowedTools: p.disallowedTools,
        maxTurns: p.maxTurns,
        effort: p.effort,
        ...(meta
          ? {
              permissionMode: meta.permissionMode,
              maxBudgetUsd: meta.maxBudgetUsd,
              timeoutMs: meta.timeoutMs,
              enabled: meta.enabled,
            }
          : {}),
      }),
      serverNames: p.mcpServers,
      skillSlugs: p.skills,
      rules: meta?.rules ?? [],
      outputStyles: meta?.outputStyles ?? [],
    };
  });
  dupSlugs(
    children.map((c) => ({ slug: c.input.slug })),
    '子智能体',
    P.agentsDir,
  );
  for (const c of sidecar.subAgents)
    if (!childFiles.some((f) => f.slug === c.slug))
      bad(`sidecar 引用的子智能体「${c.slug}」缺少子定义文件`, `${P.agentsDir}${c.slug}.md`);

  const sa = sidecar.agent;
  return {
    agent: {
      input: makeAgentInput({
        ...sa,
        slug: opts.slug ?? sa.slug,
        name: opts.name ?? sa.name,
        systemPrompt: parsedClaude.systemPrompt,
        allowedTools: checkAllowedTools(sa.allowedTools, `${S}/agent`),
      }),
      serverNames: sa.serverNames,
      skillSlugs: sa.skillSlugs,
    },
    servers: sidecar.servers,
    children,
    skills: skillList,
    workflows: workflowList,
    rules,
    styles,
    hooks: { config: portable.hooks, files: hookFiles },
    ...(sa.runtimeEnvironmentName === undefined
      ? {}
      : { runtimeEnvironmentName: sa.runtimeEnvironmentName }),
  };
}

function toServerInput(e: sp.PackageServer): sp.ServerInput {
  const base = { name: e.name, description: e.description };
  if (e.kind === 'stdio')
    return { ...base, kind: 'stdio', command: e.command, args: e.args, env: {} };
  if (e.kind === 'http') return { ...base, kind: 'http', url: e.url, headers: {} };
  return { ...base, kind: 'generated', baseUrl: e.baseUrl, headers: {} };
}

async function resolveRuntimeEnvironmentId(db: Database, explicitId?: string, pkgName?: string) {
  if (explicitId === undefined && pkgName === undefined) return null;
  const env =
    explicitId !== undefined
      ? await repo.runtimeEnvironments.getRuntimeEnvironment(db, explicitId)
      : pkgName === undefined
        ? null
        : await repo.runtimeEnvironments.getRuntimeEnvironmentByName(db, pkgName);
  if (!env)
    core.fail(
      'INVALID_REFERENCE',
      explicitId !== undefined
        ? '导入时选择的运行环境不存在，请刷新后重新选择'
        : `导入包绑定的运行环境「${pkgName}」在本机不存在；请先创建同名环境，或选择目标环境后重试`,
    );
  if ((await repo.runtimeEnvironments.resolveOnlineRuntimeEnvironment(db, env.id)) === null)
    core.fail(
      'INVALID_REFERENCE',
      `运行环境「${env.name}」还没有可用的线上版本；请先完成构建并发布后再导入`,
    );
  return env.id;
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
  auth?: PackageAuthorization,
) {
  const envId = await resolveRuntimeEnvironmentId(
    db,
    opts.runtimeEnvironmentId,
    parsed.runtimeEnvironmentName,
  );
  if (envId && auth?.authorizeResource) {
    const env = await repo.runtimeEnvironments.getRuntimeEnvironmentRow(db, envId);
    if (env)
      await auth.authorizeResource({
        kind: 'runtime_environment',
        resourceId: env.id,
        ownerBusinessId: env.ownerBusinessId,
      });
  }
  const serverEntries = parsed.servers.map((e) => ({
    input: toServerInput(e),
    tools: e.kind === 'generated' ? e.tools : undefined,
    secretKeys: e.secretKeys,
    knowledge: e.kind === 'http' && e.secretKeys.includes(sp.knowledgeTokenEnv(e.name)),
    dataDomain: e.kind === 'http' && e.secretKeys.includes(dataDomainTokenEnv(e.name)),
  }));
  const knownManaged = new Map<string, string>();
  const managedNames = serverEntries
    .filter((e) => e.knowledge || e.dataDomain)
    .map((e) => e.input.name);
  if (managedNames.length) {
    const rows = await db
      .select({ id: servers.id, name: servers.name, kind: servers.kind })
      .from(servers)
      .where(
        and(
          inArray(servers.name, managedNames),
          inArray(servers.kind, ['knowledge', 'data_domain']),
        ),
      );
    const base = opts.selfUrl.replace(/\/$/, '');
    for (const r of rows)
      knownManaged.set(`${r.kind}:${r.name}`, `${base}${sp.mcpEndpointPath(r.id)}`);
  }
  for (const { input, knowledge, dataDomain } of serverEntries) {
    if (
      input.kind === 'http' &&
      ((knowledge && knownManaged.get(`knowledge:${input.name}`) === input.url) ||
        (dataDomain && knownManaged.get(`data_domain:${input.name}`) === input.url))
    )
      continue;
    if (input.kind === 'http') await assertSafeUrl(input.url, opts.nodeEnv);
    else if (input.kind === 'generated')
      await assertServerEndpoint(input.baseUrl, {
        nodeEnv: opts.nodeEnv,
        allowlist: opts.privateHostAllowlist ?? '',
      });
  }
  const created = await repo.agentPackageImport.importAgentPackage(
    db,
    {
      businessId: opts.businessId,
      agent: {
        slug: parsed.agent.input.slug,
        values: toAgentConfigValues({ ...parsed.agent.input, runtimeEnvironmentId: envId }),
        serverNames: parsed.agent.serverNames,
        skillSlugs: parsed.agent.skillSlugs,
      },
      servers: serverEntries,
      skills: parsed.skills,
      rules: parsed.rules,
      styles: parsed.styles,
      workflows: parsed.workflows,
      hooks: parsed.hooks,
      children: parsed.children.map((c) => ({
        slug: c.input.slug,
        values: toAgentConfigValues({ ...c.input, runtimeEnvironmentId: null }),
        serverNames: c.serverNames,
        skillSlugs: c.skillSlugs,
        rules: c.rules,
        outputStyles: c.outputStyles,
      })),
    },
    auth?.authorizeResource,
  );
  return {
    ...created,
    counts: {
      files: parsed.skills.reduce((c, s) => c + s.files.length, 0),
      workflows: parsed.workflows.length,
      rules: parsed.rules.length + parsed.children.reduce((c, ch) => c + ch.rules.length, 0),
      outputStyles:
        parsed.styles.length + parsed.children.reduce((c, ch) => c + ch.outputStyles.length, 0),
      hookFiles: parsed.hooks.files.length,
      subAgents: created.createdSubAgents.length,
    },
  };
}
