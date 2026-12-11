import * as S from '@agentport/shared';
import * as acorn from 'acorn';
import type { z } from 'zod';

import { invalidInput } from './errors.js';
import { parseMarkdownFrontmatter, splitHeading, stripBom } from './plugin-display.js';
import { isRecord } from './record.js';
import * as W from './workspace.js';

export type ParsedSkill = S.SkillInput & W.SkillProvenance;

function terminalGeneratedSuffixStart(text: string): number | null {
  for (let end = text.length; end > 0;) {
    const nl = text.lastIndexOf('\n', end - 1);
    const line = text.slice(nl + 1, end).trim();
    if (!line) {
      end = nl === -1 ? 0 : nl;
      continue;
    }
    if (line !== W.GENERATED_SUFFIX_END) return null;
    for (let pos = nl; pos >= 0;) {
      const prev = pos > 0 ? text.lastIndexOf('\n', pos - 1) : -1;
      if (text.slice(prev + 1, pos).trim() === W.GENERATED_SUFFIX_START) return prev + 1;
      pos = prev;
    }
    return null;
  }
  return null;
}
const nonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const assertProjectMemory = (v: unknown, label: string, path: string) => {
  if (v !== undefined && v !== 'project')
    invalidInput(`${label}的 memory 仅支持 project；user 与 local 未纳入平台的挂载与导出契约`, path);
};
const stringList = (v: unknown, label: string, field: string, path: string): string[] =>
  v === undefined
    ? []
    : Array.isArray(v) && v.every((i) => typeof i === 'string')
      ? (v as string[])
      : invalidInput(`${label}的 ${field} 必须是字符串列表`, path);

function parseDoc(
  content: string,
  label: string,
  path: string,
  allowed: ReadonlySet<string> | string,
  opts?: { maxBytes?: number; strictTag?: string; errPath?: (first: string) => string },
) {
  const res = parseMarkdownFrontmatter(content, label, path, opts?.maxBytes ? { maxBytes: opts.maxBytes } : undefined);
  const set = typeof allowed === 'string' ? new Set(allowed.split(',')) : allowed;
  const u = [...res.fields.keys()].filter((k) => !set.has(k));
  if (u.length) {
    const msg = opts?.strictTag
      ? `不支持的${opts.strictTag}前置字段：${u.join('、')}（可能改变运行时行为）`
      : `${label}含不支持的字段：${u.join('、')}`;
    invalidInput(msg, opts?.errPath ? opts.errPath(u[0] ?? '') : `${path}/${u[0] ?? ''}`);
  }
  return res;
}
function parseWithZod<T>(
  schema: z.ZodType<T>,
  data: unknown,
  label: string,
  mapField: (raw: string) => string = (f) => f,
  prefix = '/',
): T {
  const p = schema.safeParse(data);
  if (p.success) return p.data;
  const issue = p.error.issues[0];
  const field = mapField(String(issue?.path[0] ?? 'name'));
  return invalidInput(`${label}的 ${field} 无效：${issue?.message ?? '字段不合法'}`, `${prefix}${field}`);
}

export function parseClaudeMd(content: string): { name: string; systemPrompt: string } {
  const text = stripBom(content).replace(/\r\n/g, '\n');
  const first = text.split('\n', 1)[0] ?? '';
  const h = /^#[ \t]+(.+?)[ \t]*$/.exec(first);
  if (!h?.[1]) invalidInput('CLAUDE.md 必须以一行 `# 智能体名称` 开头', '/CLAUDE.md');
  const after = text.slice(first.length + 1);
  return {
    name: h[1].trim(),
    systemPrompt: after
      .slice(0, terminalGeneratedSuffixStart(after) ?? after.length)
      .replace(/^\r?\n/, '')
      .trim(),
  };
}

export function parseChildAgentMd(content: string, path: string) {
  const { fields, body } = parseDoc(content, '子智能体文件', path, W.CHILD_AGENT_FRONTMATTER_KEYS, {
    maxBytes: 200_000,
  });
  assertProjectMemory(fields.get('memory'), '子智能体文件', `${path}/memory`);
  const [name, model, maxTurns, effort, description] = ['name', 'model', 'maxTurns', 'effort', 'description'].map((k) =>
    fields.get(k),
  );
  if (typeof name !== 'string' || !S.slugSchema.safeParse(name).success)
    invalidInput('子智能体文件的 name 必须是合法 slug', `${path}/name`);
  if (!nonEmptyStr(model) || model === 'inherit')
    invalidInput('子智能体文件的 model 必须是非空模型名', `${path}/model`);
  if (maxTurns !== undefined && (!Number.isInteger(maxTurns) || (maxTurns as number) <= 0))
    invalidInput('子智能体文件的 maxTurns 必须是正整数', `${path}/maxTurns`);
  const effortLevel = S.effortSchema.options.find((l) => l === effort);
  if (effort !== undefined && effortLevel === undefined)
    invalidInput('子智能体文件的 effort 取值不合法', `${path}/effort`);
  const text = body.replace(/\r\n/g, '\n');
  const sfx = terminalGeneratedSuffixStart(text);
  const { body: rest, displayName } = splitHeading(text.slice(0, sfx ?? text.length));
  let prompt = rest.replace(/^(?:[ \t]*\n)+/, '');
  if (displayName !== undefined && typeof description === 'string') {
    const para = description.replace(/\r\n/g, '\n');
    if (prompt.replace(/\n+$/, '') === para) prompt = '';
    else if (prompt.startsWith(`${para}\n\n`)) prompt = prompt.slice(para.length + 2);
  }
  prompt = prompt.trim();
  if (!prompt && sfx === null) invalidInput('子智能体文件的正文不能为空', path);
  const list = (k: string) => stringList(fields.get(k), '子智能体文件', k, path);
  return {
    slug: name,
    name: displayName ?? name,
    description: typeof description === 'string' ? description : '',
    model,
    maxTurns: (maxTurns as number | undefined) ?? S.agentInputSchema.shape.maxTurns.parse(undefined),
    ...(effortLevel !== undefined && { effort: effortLevel }),
    skills: list('skills'),
    mcpServers: list('mcpServers'),
    disallowedTools: list('disallowedTools'),
    systemPrompt: prompt,
  };
}

export function parseRuleMd(content: string, slug: string, path: string) {
  const text = stripBom(content);
  if (!/^---[ \t]*\r?\n/.test(text)) return { slug, content: text.trim(), globs: '' };
  const { fields, body } = parseDoc(text, '规则文件', path, 'paths');
  return { slug, content: body.trim(), globs: stringList(fields.get('paths'), '规则文件', 'paths', path).join(', ') };
}
export function parseOutputStyleMd(content: string, slug: string, path: string) {
  const { fields, body } = parseDoc(content, '输出风格文件', path, 'name,description,keep-coding-instructions');
  const [name, keep, desc] = [fields.get('name'), fields.get('keep-coding-instructions'), fields.get('description')];
  if (name !== undefined && name !== slug) invalidInput('输出风格文件的 name 必须与文件名一致', `${path}/name`);
  if (keep !== undefined && typeof keep !== 'boolean')
    invalidInput('keep-coding-instructions 必须是布尔值', `${path}/keep-coding-instructions`);
  return {
    slug,
    description: typeof desc === 'string' ? desc : '',
    keepCodingInstructions: keep === true,
    body: body.trim(),
  };
}

export function parseAgentMd(content: string): { agent: S.AgentInput; warnings: string[] } {
  const { fields, body: rawBody } = parseDoc(
    content,
    '智能体文件',
    '/agentMd',
    'name,description,model,maxTurns,effort,memory',
    { strictTag: '智能体', errPath: (f) => `/${f}` },
  );
  assertProjectMemory(fields.get('memory'), '智能体文件', '/memory');
  const [name, desc, model] = [fields.get('name'), fields.get('description'), fields.get('model')];
  if (!nonEmptyStr(desc)) invalidInput('智能体文件的 description 不能为空', '/description');
  if (model !== undefined) {
    if (!nonEmptyStr(model)) invalidInput('智能体文件的 model 必须是非空字符串', '/model');
    if (model === 'inherit')
      invalidInput('智能体文件的 model 不支持 inherit（导入的是根智能体，无父会话可继承）', '/model');
  }
  const body = rawBody.trim();
  if (!body) invalidInput('智能体文件的正文（系统提示）不能为空', '/body');
  const agent = parseWithZod(
    S.agentInputSchema,
    {
      slug: name,
      name,
      description: desc,
      ...(model !== undefined && { model }),
      systemPrompt: body,
      maxTurns: fields.get('maxTurns'),
      effort: fields.get('effort'),
    },
    '智能体文件',
    (f) => (f === 'slug' ? 'name' : f === 'systemPrompt' ? 'body' : f),
  );
  return { agent, warnings: ['仅导入角色定义；平台运行限制与权限采用默认值，请检查后运行。'] };
}

function plainValue(v: unknown, path: string): unknown {
  if (v instanceof Map)
    return Object.fromEntries([...v].map(([k, x]) => [String(k), plainValue(x, `${path}.${String(k)}`)]));
  if (Array.isArray(v)) return v.map((x, i) => plainValue(x, `${path}[${i}]`));
  if (typeof v === 'number' && !Number.isFinite(v)) invalidInput(`SKILL.md 的 ${path} 必须是有限数字`, '/metadata');
  return v;
}
export function parseSkillMd(content: string, options?: { slug?: string }): { skill: ParsedSkill; warnings: string[] } {
  const { fields, body: rawBody } = parseDoc(
    content,
    'SKILL.md',
    '/skillMd',
    'name,description,license,compatibility,metadata',
    { strictTag: ' SKILL.md ', errPath: () => '/skillMd' },
  );
  const { body: instructions, displayName } = splitHeading(rawBody);
  const rawName = fields.get('name');
  const raw = {
    slug: options?.slug ?? rawName,
    name: displayName ?? rawName,
    description: fields.get('description'),
    body: instructions.trim(),
  };
  const { slug, name, description, body } = parseWithZod(S.skillInputSchema, raw, 'SKILL.md', (f) =>
    f === 'slug' ? 'name' : f,
  );
  const skill: ParsedSkill = { slug, name, description, body };
  for (const key of ['license', 'compatibility'] as const) {
    const val = fields.get(key);
    if (val === undefined) continue;
    if (typeof val !== 'string') invalidInput(`SKILL.md 的 ${key} 必须是字符串`, `/${key}`);
    if (val.length > 200) invalidInput(`SKILL.md 的 ${key} 不能超过 200 个字符`, `/${key}`);
    skill[key] = val;
  }
  const metadata = fields.get('metadata');
  if (metadata !== undefined) {
    const plain = plainValue(metadata, 'metadata');
    if (!isRecord(plain)) invalidInput('SKILL.md 的 metadata 必须是映射', '/metadata');
    skill.metadata = plain;
  }
  return { skill, warnings: [] };
}

export function buildSkillDraft(i: {
  agentName: string;
  runId: string;
  steps: Array<{ kind: 'user' | 'assistant' | 'tool'; text?: string; name?: string | null }>;
}) {
  const texts = (kind: 'user' | 'assistant') =>
    i.steps.flatMap((s) => (s.kind === kind && s.text?.trim() ? [s.text.trim()] : []));
  const [prompt, assistant] = [texts('user')[0] ?? '', texts('assistant').join('\n\n')];
  const tools = [...new Set(i.steps.flatMap((s) => (s.kind === 'tool' && s.name ? [s.name] : [])))];
  const task = (prompt.split('\n').find((l) => l.trim()) ?? prompt).trim() || `运行 ${i.runId}`;
  const name = `${i.agentName} · ${task}`.slice(0, 120);
  const description = (task.length > 140 ? `${task.slice(0, 137)}…` : task) || '从一次运行沉淀的技能';
  const sections = [
    '## 适用场景',
    prompt || '（原始任务已不可用）',
    ...(tools.length ? ['## 使用到的工具', tools.map((t) => `- \`${t}\``).join('\n')] : []),
    ...(assistant ? ['## 参考做法', assistant.length > 4000 ? `${assistant.slice(0, 4000)}…` : assistant] : []),
  ];
  const cleaned = `${i.agentName}-${task}`
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  const slug = (
    cleaned ? (/^[a-z0-9]/.test(cleaned) ? cleaned : `skill-${cleaned}`) : `run-${i.runId.slice(-8)}`
  ).slice(0, 64);
  return { slug, name, description, body: `# ${name}\n\n${sections.join('\n\n')}\n` };
}

const ENTRY_FIELDS = new Set('type,command,args,env,url,headers'.split(','));
const safeNames = (keys: string[]) => keys.filter((k) => /^[\w.-]{1,64}$/.test(k)).join('、') || '（已省略）';
const MCP_ISSUE_TEXT: Record<string, string> = Object.fromEntries(
  'invalid_type=类型或取值不合法,invalid_value=类型或取值不合法,invalid_format=格式不合法,too_small=长度不合法,too_big=长度不合法,invalid_key=的键名不合法'
    .split(',')
    .map((p) => p.split('=') as [string, string]),
);
const describeMcpIssue = (issue: z.core.$ZodIssue): string => {
  const field =
    issue.path
      .flatMap((s) => (typeof s === 'number' ? [`[${s}]`] : typeof s === 'string' && ENTRY_FIELDS.has(s) ? [s] : []))
      .join('.') || '条目';
  return issue.code === 'unrecognized_keys'
    ? `${field} 含未知字段：${safeNames(issue.keys)}`
    : issue.code === 'custom'
      ? `${field}：${issue.message}`
      : `${field} ${MCP_ISSUE_TEXT[issue.code] ?? '不合法'}`;
};

export function parseMcpJson(text: string): S.ServerInput[] {
  function bad(m: string): never {
    return invalidInput(m, 'mcpJson');
  }
  if (Buffer.byteLength(text, 'utf8') > 1_048_576) bad('文件超过 1 MiB 上限');
  let root: unknown;
  try {
    root = JSON.parse(stripBom(text));
  } catch {
    bad('不是合法的 JSON');
  }
  if (!isRecord(root)) bad('顶层必须是对象');
  const unknownRoot = Object.keys(root).filter((k) => k !== 'mcpServers');
  if (unknownRoot.length) bad(`顶层含未知字段：${safeNames(unknownRoot)}`);
  if (!isRecord(root.mcpServers)) bad('缺少 mcpServers 对象');
  const entries = Object.entries(root.mcpServers);
  if (!entries.length) bad('mcpServers 至少需要一个 Server');
  if (entries.length > 100) bad('mcpServers 最多 100 个 Server');
  return entries.map(([name, entry]) => {
    if (!isRecord(entry)) bad('Server 条目必须是对象');
    if (!S.slugSchema.safeParse(name).success) bad('Server 名称只能是 1-64 位小写字母、数字、- 或 _');
    if (entry.type !== undefined && !['stdio', 'http', 'streamable-http'].includes(entry.type as string))
      bad('type 仅支持 http / streamable-http；stdio 条目省略 type');
    const parsed = S.mcpJsonEntrySchema.safeParse(entry);
    if (!parsed.success) bad(`「${name}」配置不合法：${parsed.error.issues.map(describeMcpIssue).join('；')}`);
    const input = S.serverInputSchema.safeParse({
      ...parsed.data,
      name,
      kind: parsed.data.type === 'stdio' ? 'stdio' : 'http',
      description: '',
    });
    if (!input.success) bad(`「${name}」配置不完整`);
    return input.data;
  });
}

function badWf(m: string, p = '/workflow'): never {
  return invalidInput(m, p);
}
function readMetaLiteral(node: acorn.Expression | acorn.SpreadElement | null, depth: number): string | undefined {
  if (depth > 64) badWf('meta 字面量嵌套过深');
  if (node?.type === 'Literal') {
    if (typeof node.value === 'string') return node.value;
    if (node.value === null || typeof node.value === 'number' || typeof node.value === 'boolean') return undefined;
  } else if (node?.type === 'TemplateLiteral') {
    if (node.expressions.length) badWf('meta 不支持模板插值');
    return node.quasis[0]?.value.cooked ?? badWf('meta 的字符串字面量转义不合法');
  } else if (
    node?.type === 'UnaryExpression' &&
    (node.operator === '+' || node.operator === '-') &&
    node.argument.type === 'Literal' &&
    typeof node.argument.value === 'number'
  )
    return undefined;
  else if (node?.type === 'ArrayExpression') {
    for (const item of node.elements) readMetaLiteral(item, depth + 1);
    return undefined;
  } else if (node?.type === 'ObjectExpression') {
    readMetaFields(node, depth + 1);
    return undefined;
  }
  return badWf('meta 只支持字符串、数字、布尔、null 及其数组/对象字面量');
}
function readMetaFields(node: acorn.ObjectExpression, depth: number) {
  const fields = new Map<string, string | undefined>();
  for (const p of node.properties) {
    if (p.type !== 'Property' || p.kind !== 'init' || p.computed || p.method || p.shorthand)
      badWf('meta 只能包含字面量字段');
    const name = p.key.type === 'Identifier' ? p.key.name : p.key.type === 'Literal' ? p.key.value : null;
    if (typeof name !== 'string') badWf('meta 的对象键必须是标识符或字符串字面量');
    if (fields.has(name)) badWf(`meta 的 ${name} 重复`);
    const val = readMetaLiteral(p.value, depth);
    if (depth === 0 && (name === 'name' || name === 'description') && val === undefined)
      badWf(`meta 的 ${name} 必须是字符串字面量`, `/workflow/${name}`);
    fields.set(name, val);
  }
  return fields;
}

export function parseWorkflowMeta(content: string): { name: string; description: string } {
  const text = stripBom(content).replace(/\r\n/g, '\n');
  if (text.length > S.AGENT_WORKFLOW_CONTENT_MAX) badWf(`工作流脚本不能超过 ${S.AGENT_WORKFLOW_CONTENT_MAX} 个字符`);
  const opts = { ecmaVersion: 'latest', sourceType: 'module', preserveParens: true } as const;
  const { tokTypes: T } = acorn;
  let fields: Map<string, string | undefined>;
  try {
    const tokens = acorn.tokenizer(text, opts);
    const hdr = [T._export, T._const, T.name, T.eq, T.braceL];
    const start = hdr.map(() => tokens.getToken());
    if (
      !start[2] ||
      !start[4] ||
      start.some((t, i) => t.type !== hdr[i]) ||
      text.slice(start[2].start, start[2].end) !== 'meta'
    )
      badWf('工作流脚本的第一条语句必须是 `export const meta = { name, description, ... }`');
    const meta = acorn.parseExpressionAt(text, start[4].start, opts);
    if (meta.type !== 'ObjectExpression') badWf('meta 只能包含字面量字段');
    const next = acorn.tokenizer(text.slice(meta.end), opts).getToken();
    if (
      next.type !== T.semi &&
      next.type !== T.eof &&
      !/[\n\r\u2028\u2029]/.test(text.slice(meta.end, meta.end + next.start))
    )
      badWf('meta 声明未结束');
    fields = readMetaFields(meta, 0);
  } catch (err) {
    if (err instanceof SyntaxError) badWf('工作流脚本的 meta 语法不合法');
    if (err instanceof RangeError) badWf('meta 字面量嵌套过深');
    throw err;
  }
  const [name, description] = [fields.get('name'), fields.get('description')];
  if (name === undefined) badWf('meta 缺少 name', '/workflow/name');
  if (description === undefined) badWf('meta 缺少 description', '/workflow/description');
  const parsed = parseWithZod(
    S.agentWorkflowInputSchema,
    { slug: 'workflow', name, description, content: text },
    'meta',
    undefined,
    '/workflow/',
  );
  return { name: parsed.name, description: parsed.description };
}

function parseJsonObj(s: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(s);
    return isRecord(v) ? v : null;
  } catch {
    return null;
  }
}
export function renderPlugin(p: {
  slug: string;
  runtimeName: string;
  allowHooks: boolean;
  allowMcp: boolean;
  files: Array<{ path: string; content: string; executable: boolean }>;
}): W.WorkspacePlugin {
  const MANIFEST = '.claude-plugin/plugin.json';
  const kept = p.files.filter(
    (f) =>
      (p.allowHooks || (f.path !== 'hooks' && !f.path.startsWith('hooks/'))) && (p.allowMcp || f.path !== '.mcp.json'),
  );
  const manifest = parseJsonObj(kept.find((f) => f.path === MANIFEST)?.content ?? '');
  const rewrite =
    manifest !== null &&
    (manifest.name !== p.runtimeName ||
      (!p.allowHooks && manifest.hooks !== undefined) ||
      (!p.allowMcp && manifest.mcpServers !== undefined));
  if (manifest) {
    if (!p.allowHooks) delete manifest.hooks;
    if (!p.allowMcp) delete manifest.mcpServers;
    manifest.name = p.runtimeName;
  }
  const files = kept.map((f) =>
    f.path === MANIFEST && rewrite && manifest ? { ...f, content: `${JSON.stringify(manifest, null, 2)}\n` } : f,
  );
  const mcpNames = new Set<string>();
  if (p.allowMcp) {
    const mcpObj = parseJsonObj(files.find((f) => f.path === '.mcp.json')?.content ?? '');
    for (const src of [manifest?.mcpServers, mcpObj?.mcpServers ?? mcpObj])
      if (isRecord(src)) for (const n of Object.keys(src)) mcpNames.add(n);
  }
  const skillNames = files.flatMap((f) => /^skills\/([^/]+)\/SKILL\.md$/.exec(f.path)?.[1] ?? []);
  return {
    slug: p.slug,
    runtimeName: p.runtimeName,
    skillNames,
    mcpServerNames: [...mcpNames],
    hasAgents: files.some((f) => /^agents\/.+\.md$/.test(f.path)),
    files,
  };
}
