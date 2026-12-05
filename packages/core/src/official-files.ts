import {
  AGENT_WORKFLOW_CONTENT_MAX,
  type AgentInput,
  agentInputSchema,
  agentWorkflowInputSchema,
  effortSchema,
  mcpJsonEntrySchema,
  type ServerInput,
  type SkillInput,
  serverInputSchema,
  skillInputSchema,
  slugSchema,
} from '@agentport/shared';
import {
  type Expression,
  type ObjectExpression,
  parseExpressionAt,
  type SpreadElement,
  tokenizer,
  tokTypes,
} from 'acorn';
import { isMap, parseDocument } from 'yaml';
import type { z } from 'zod';
import { fail, invalidInput } from './errors.js';
import { parseMarkdownFrontmatter, splitHeading, stripBom } from './plugin-display.js';
import { isRecord } from './record.js';
import {
  CHILD_AGENT_FRONTMATTER_KEYS,
  GENERATED_SUFFIX_END,
  GENERATED_SUFFIX_START,
  type SkillProvenance,
  type WorkspacePlugin,
} from './workspace.js';

export type ParsedSkill = SkillInput & SkillProvenance;

function terminalGeneratedSuffix(text: string): { start: number; end: number } | null {
  const lines: Array<{ v: string; s: number; e: number }> = [];
  for (let s = 0; ; ) {
    const nl = text.indexOf('\n', s);
    const e = nl === -1 ? text.length : nl;
    lines.push({ v: text.slice(s, e), s, e });
    if (nl === -1) break;
    s = nl + 1;
  }
  let last = lines.length - 1;
  while (last >= 0 && lines[last]?.v.trim() === '') last--;
  if (last < 0 || lines[last]?.v.trim() !== GENERATED_SUFFIX_END) return null;
  for (let i = last - 1; i >= 0; i--) {
    if (lines[i]?.v.trim() === GENERATED_SUFFIX_START) {
      return { start: lines[i]?.s ?? 0, end: lines[last]?.e ?? text.length };
    }
  }
  return null;
}

const assertProjectMemory = (v: unknown, label: string, path: string) => {
  if (v !== undefined && v !== 'project') {
    fail(
      'INVALID_INPUT',
      `${label}的 memory 仅支持 project；user 与 local 未纳入平台的挂载与导出契约`,
      { path },
    );
  }
};
const stringList = (v: unknown, label: string, field: string, path: string): string[] => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((i) => typeof i !== 'string')) {
    fail('INVALID_INPUT', `${label}的 ${field} 必须是字符串列表`, { path });
  }
  return v as string[];
};
const checkKeys = (
  fields: Map<string, unknown>,
  allowed: ReadonlySet<string>,
  msg: (u: string[]) => string,
  pathOf: (first: string) => string,
) => {
  const u = [...fields.keys()].filter((k) => !allowed.has(k));
  if (u.length) invalidInput(msg(u), pathOf(u[0] ?? ''));
};
const parseWithZod = <T>(
  schema: z.ZodType<T>,
  data: unknown,
  label: string,
  mapField: (raw: string) => string,
  pathPrefix = '/',
): T => {
  const p = schema.safeParse(data);
  if (p.success) return p.data;
  const issue = p.error.issues[0];
  const field = mapField(String(issue?.path[0] ?? 'name'));
  invalidInput(
    `${label}的 ${field} 无效：${issue?.message ?? '字段不合法'}`,
    `${pathPrefix}${field}`,
  );
};

export function parseClaudeMd(content: string): { name: string; systemPrompt: string } {
  const text = stripBom(content).replace(/\r\n/g, '\n');
  const first = text.split('\n', 1)[0] ?? '';
  const h = /^#[ \t]+(.+?)[ \t]*$/.exec(first);
  if (!h?.[1])
    fail('INVALID_INPUT', 'CLAUDE.md 必须以一行 `# 智能体名称` 开头', { path: '/CLAUDE.md' });
  const after = text.slice(first.length + 1);
  const sfx = terminalGeneratedSuffix(after);
  return {
    name: h[1].trim(),
    systemPrompt: after
      .slice(0, sfx?.start ?? after.length)
      .replace(/^\r?\n/, '')
      .trim(),
  };
}

export function parseChildAgentMd(content: string, path: string) {
  const { fields, body } = parseMarkdownFrontmatter(content, '子智能体文件', path, {
    maxBytes: 200_000,
  });
  checkKeys(
    fields,
    CHILD_AGENT_FRONTMATTER_KEYS,
    (u) => `子智能体文件含不支持的字段：${u.join('、')}`,
    (f) => `${path}/${f}`,
  );
  assertProjectMemory(fields.get('memory'), '子智能体文件', `${path}/memory`);
  const name = fields.get('name');
  if (typeof name !== 'string' || !slugSchema.safeParse(name).success) {
    invalidInput('子智能体文件的 name 必须是合法 slug', `${path}/name`);
  }
  const model = fields.get('model');
  if (typeof model !== 'string' || !model.trim() || model === 'inherit') {
    invalidInput('子智能体文件的 model 必须是非空模型名', `${path}/model`);
  }
  const maxTurns = fields.get('maxTurns');
  if (maxTurns !== undefined && (!Number.isInteger(maxTurns) || (maxTurns as number) <= 0)) {
    invalidInput('子智能体文件的 maxTurns 必须是正整数', `${path}/maxTurns`);
  }
  const effort = fields.get('effort');
  const effortLevel = effortSchema.options.find((l) => l === effort);
  if (effort !== undefined && effortLevel === undefined)
    invalidInput('子智能体文件的 effort 取值不合法', `${path}/effort`);
  const description = fields.get('description');
  const text = body.replace(/\r\n/g, '\n');
  const sfx = terminalGeneratedSuffix(text);
  const { body: rest, displayName } = splitHeading(text.slice(0, sfx?.start ?? text.length));
  let prompt = rest.replace(/^(?:[ \t]*\n)+/, '');
  if (displayName !== undefined && typeof description === 'string') {
    const para = description.replace(/\r\n/g, '\n');
    if (prompt.replace(/\n+$/, '') === para) prompt = '';
    else if (prompt.startsWith(`${para}\n\n`)) prompt = prompt.slice(para.length + 2);
  }
  prompt = prompt.trim();
  if (!prompt && !sfx) invalidInput('子智能体文件的正文不能为空', path);
  return {
    slug: name,
    name: displayName ?? name,
    description: typeof description === 'string' ? description : '',
    model,
    maxTurns: (maxTurns as number | undefined) ?? agentInputSchema.shape.maxTurns.parse(undefined),
    ...(effortLevel === undefined ? {} : { effort: effortLevel }),
    skills: stringList(fields.get('skills'), '子智能体文件', 'skills', path),
    mcpServers: stringList(fields.get('mcpServers'), '子智能体文件', 'mcpServers', path),
    disallowedTools: stringList(
      fields.get('disallowedTools'),
      '子智能体文件',
      'disallowedTools',
      path,
    ),
    systemPrompt: prompt,
  };
}

const RULE_KEYS = new Set(['paths']);
export function parseRuleMd(content: string, slug: string, path: string) {
  const text = stripBom(content);
  if (!/^---[ \t]*\r?\n/.test(text)) return { slug, content: text.trim(), globs: '' };
  const { fields, body } = parseMarkdownFrontmatter(text, '规则文件', path);
  checkKeys(
    fields,
    RULE_KEYS,
    (u) => `规则文件含不支持的字段：${u.join('、')}`,
    (f) => `${path}/${f}`,
  );
  return {
    slug,
    content: body.trim(),
    globs: stringList(fields.get('paths'), '规则文件', 'paths', path).join(', '),
  };
}

const STYLE_KEYS = new Set(['name', 'description', 'keep-coding-instructions']);
export function parseOutputStyleMd(content: string, slug: string, path: string) {
  const { fields, body } = parseMarkdownFrontmatter(content, '输出风格文件', path);
  checkKeys(
    fields,
    STYLE_KEYS,
    (u) => `输出风格文件含不支持的字段：${u.join('、')}`,
    (f) => `${path}/${f}`,
  );
  const name = fields.get('name');
  if (name !== undefined && name !== slug)
    invalidInput('输出风格文件的 name 必须与文件名一致', `${path}/name`);
  const keep = fields.get('keep-coding-instructions');
  if (keep !== undefined && typeof keep !== 'boolean') {
    invalidInput('keep-coding-instructions 必须是布尔值', `${path}/keep-coding-instructions`);
  }
  const desc = fields.get('description');
  return {
    slug,
    description: typeof desc === 'string' ? desc : '',
    keepCodingInstructions: keep === true,
    body: body.trim(),
  };
}

const AGENT_MD_KEYS = new Set(['name', 'description', 'model', 'maxTurns', 'effort', 'memory']);
export function parseAgentMd(content: string): { agent: AgentInput; warnings: string[] } {
  const { fields, body: rawBody } = parseMarkdownFrontmatter(content, '智能体文件', '/agentMd');
  checkKeys(
    fields,
    AGENT_MD_KEYS,
    (u) => `不支持的智能体前置字段：${u.join('、')}（可能改变运行时行为）`,
    (f) => `/${f}`,
  );
  assertProjectMemory(fields.get('memory'), '智能体文件', '/memory');
  const desc = fields.get('description');
  if (typeof desc !== 'string' || !desc.trim())
    invalidInput('智能体文件的 description 不能为空', '/description');
  const model = fields.get('model');
  if (model !== undefined) {
    if (typeof model !== 'string' || !model.trim())
      invalidInput('智能体文件的 model 必须是非空字符串', '/model');
    if (model === 'inherit') {
      invalidInput(
        '智能体文件的 model 不支持 inherit（导入的是根智能体，无父会话可继承）',
        '/model',
      );
    }
  }
  const body = rawBody.trim();
  if (!body) invalidInput('智能体文件的正文（系统提示）不能为空', '/body');
  const name = fields.get('name');
  const agent = parseWithZod(
    agentInputSchema,
    {
      slug: name,
      name,
      description: desc,
      ...(model === undefined ? {} : { model }),
      systemPrompt: body,
      maxTurns: fields.get('maxTurns'),
      effort: fields.get('effort'),
    },
    '智能体文件',
    (f) => (f === 'slug' ? 'name' : f === 'systemPrompt' ? 'body' : f),
  );
  return { agent, warnings: ['仅导入角色定义；平台运行限制与权限采用默认值，请检查后运行。'] };
}

const SKILL_MD_KEYS = new Set(['name', 'description', 'license', 'compatibility', 'metadata']);
function plainValue(v: unknown, path: string): unknown {
  if (v instanceof Map)
    return Object.fromEntries(
      [...v].map(([k, x]) => [String(k), plainValue(x, `${path}.${String(k)}`)]),
    );
  if (Array.isArray(v)) return v.map((x, i) => plainValue(x, `${path}[${i}]`));
  if (typeof v === 'number' && !Number.isFinite(v))
    invalidInput(`SKILL.md 的 ${path} 必须是有限数字`, '/metadata');
  return v;
}

export function parseSkillMd(
  content: string,
  options?: { slug?: string },
): { skill: ParsedSkill; warnings: string[] } {
  const { fields, body: rawBody } = parseMarkdownFrontmatter(content, 'SKILL.md', '/skillMd');
  checkKeys(
    fields,
    SKILL_MD_KEYS,
    (u) => `不支持的 SKILL.md 前置字段：${u.join('、')}（可能改变运行时行为）`,
    () => '/skillMd',
  );
  const { body: instructions, displayName } = splitHeading(rawBody);
  const rawName = fields.get('name');
  const data = parseWithZod(
    skillInputSchema,
    {
      slug: options?.slug ?? rawName,
      name: displayName ?? rawName,
      description: fields.get('description'),
      body: instructions.trim(),
    },
    'SKILL.md',
    (f) => (f === 'slug' ? 'name' : f),
  );
  const skill: ParsedSkill = {
    slug: data.slug,
    name: data.name,
    description: data.description,
    body: data.body,
  };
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
  const prompt = i.steps.find((s) => s.kind === 'user' && s.text?.trim())?.text?.trim() ?? '';
  const assistant = i.steps
    .filter((s) => s.kind === 'assistant' && s.text?.trim())
    .map((s) => s.text?.trim() ?? '')
    .join('\n\n')
    .trim();
  const tools = [
    ...new Set(i.steps.filter((s) => s.kind === 'tool' && s.name).map((s) => s.name ?? '')),
  ];
  const task = (prompt.split('\n').find((l) => l.trim()) ?? prompt).trim() || `运行 ${i.runId}`;
  const name = `${i.agentName} · ${task}`.slice(0, 120);
  const description =
    (task.length > 140 ? `${task.slice(0, 137)}…` : task) || '从一次运行沉淀的技能';
  const sections = [
    '## 适用场景',
    prompt || '（原始任务已不可用）',
    ...(tools.length ? ['## 使用到的工具', tools.map((t) => `- \`${t}\``).join('\n')] : []),
    ...(assistant
      ? ['## 参考做法', assistant.length > 4000 ? `${assistant.slice(0, 4000)}…` : assistant]
      : []),
  ];
  const cleaned = `${i.agentName}-${task}`
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  const slug = cleaned
    ? (/^[a-z0-9]/.test(cleaned) ? cleaned : `skill-${cleaned}`).slice(0, 64)
    : `run-${i.runId.slice(-8)}`.slice(0, 64);
  return { slug, name, description, body: `# ${name}\n\n${sections.join('\n\n')}\n` };
}

const ENTRY_FIELDS = new Set(['type', 'command', 'args', 'env', 'url', 'headers']);
const safeNames = (keys: string[]) =>
  keys.filter((k) => /^[\w.-]{1,64}$/.test(k)).join('、') || '（已省略）';
const MCP_ISSUE_TEXT: Partial<Record<string, string>> = {
  invalid_type: '类型或取值不合法',
  invalid_value: '类型或取值不合法',
  invalid_format: '格式不合法',
  too_small: '长度不合法',
  too_big: '长度不合法',
  invalid_key: '的键名不合法',
};

function describeMcpIssue(issue: z.core.$ZodIssue): string {
  const field =
    issue.path
      .flatMap((s) =>
        typeof s === 'number'
          ? [`[${s}]`]
          : typeof s === 'string' && ENTRY_FIELDS.has(s)
            ? [s]
            : [],
      )
      .join('.') || '条目';
  if (issue.code === 'unrecognized_keys') return `${field} 含未知字段：${safeNames(issue.keys)}`;
  if (issue.code === 'custom') return `${field}：${issue.message}`;
  return `${field} ${MCP_ISSUE_TEXT[issue.code] ?? '不合法'}`;
}

export function parseMcpJson(text: string): ServerInput[] {
  if (Buffer.byteLength(text, 'utf8') > 1_048_576) invalidInput('文件超过 1 MiB 上限', 'mcpJson');
  let root: unknown;
  try {
    root = JSON.parse(stripBom(text));
  } catch {
    invalidInput('不是合法的 JSON', 'mcpJson');
  }
  if (!isRecord(root)) invalidInput('顶层必须是对象', 'mcpJson');
  const unknownRoot = Object.keys(root).filter((k) => k !== 'mcpServers');
  if (unknownRoot.length) invalidInput(`顶层含未知字段：${safeNames(unknownRoot)}`, 'mcpJson');
  if (!isRecord(root.mcpServers)) invalidInput('缺少 mcpServers 对象', 'mcpJson');
  const entries = Object.entries(root.mcpServers);
  if (!entries.length) invalidInput('mcpServers 至少需要一个 Server', 'mcpJson');
  if (entries.length > 100) invalidInput('mcpServers 最多 100 个 Server', 'mcpJson');
  return entries.map(([name, entry]) => {
    if (!isRecord(entry)) invalidInput('Server 条目必须是对象', 'mcpJson');
    if (!slugSchema.safeParse(name).success)
      invalidInput('Server 名称只能是 1-64 位小写字母、数字、- 或 _', 'mcpJson');
    if (
      entry.type !== undefined &&
      entry.type !== 'stdio' &&
      entry.type !== 'http' &&
      entry.type !== 'streamable-http'
    ) {
      invalidInput('type 仅支持 http / streamable-http；stdio 条目省略 type', 'mcpJson');
    }
    const parsed = mcpJsonEntrySchema.safeParse(entry);
    if (!parsed.success)
      invalidInput(
        `「${name}」配置不合法：${parsed.error.issues.map(describeMcpIssue).join('；')}`,
        'mcpJson',
      );
    const input = serverInputSchema.safeParse({
      ...parsed.data,
      name,
      kind: parsed.data.type === 'stdio' ? 'stdio' : 'http',
      description: '',
    });
    if (!input.success) invalidInput(`「${name}」配置不完整`, 'mcpJson');
    return input.data;
  });
}

function readMetaLiteral(
  node: Expression | SpreadElement | null,
  depth: number,
): string | undefined {
  if (depth > 64) invalidInput('meta 字面量嵌套过深', '/workflow');
  if (node?.type === 'Literal') {
    if (typeof node.value === 'string') return node.value;
    if (node.value === null || typeof node.value === 'number' || typeof node.value === 'boolean')
      return undefined;
  } else if (node?.type === 'TemplateLiteral') {
    if (node.expressions.length) invalidInput('meta 不支持模板插值', '/workflow');
    return (
      node.quasis[0]?.value.cooked ?? invalidInput('meta 的字符串字面量转义不合法', '/workflow')
    );
  } else if (
    node?.type === 'UnaryExpression' &&
    (node.operator === '+' || node.operator === '-') &&
    node.argument.type === 'Literal' &&
    typeof node.argument.value === 'number'
  ) {
    return undefined;
  } else if (node?.type === 'ArrayExpression') {
    for (const item of node.elements) readMetaLiteral(item, depth + 1);
    return undefined;
  } else if (node?.type === 'ObjectExpression') {
    readMetaFields(node, depth + 1);
    return undefined;
  }
  return invalidInput('meta 只支持字符串、数字、布尔、null 及其数组/对象字面量', '/workflow');
}

function readMetaFields(node: ObjectExpression, depth: number) {
  const fields = new Map<string, string | undefined>();
  for (const p of node.properties) {
    if (p.type !== 'Property' || p.kind !== 'init' || p.computed || p.method || p.shorthand) {
      invalidInput('meta 只能包含字面量字段', '/workflow');
    }
    const name =
      p.key.type === 'Identifier' ? p.key.name : p.key.type === 'Literal' ? p.key.value : null;
    if (typeof name !== 'string')
      invalidInput('meta 的对象键必须是标识符或字符串字面量', '/workflow');
    if (fields.has(name)) invalidInput(`meta 的 ${name} 重复`, '/workflow');
    const val = readMetaLiteral(p.value, depth);
    if (depth === 0 && (name === 'name' || name === 'description') && val === undefined) {
      invalidInput(`meta 的 ${name} 必须是字符串字面量`, `/workflow/${name}`);
    }
    fields.set(name, val);
  }
  return fields;
}

export function parseWorkflowMeta(content: string): { name: string; description: string } {
  const text = stripBom(content).replace(/\r\n/g, '\n');
  if (text.length > AGENT_WORKFLOW_CONTENT_MAX) {
    invalidInput(`工作流脚本不能超过 ${AGENT_WORKFLOW_CONTENT_MAX} 个字符`, '/workflow');
  }
  const opts = { ecmaVersion: 'latest', sourceType: 'module', preserveParens: true } as const;
  let metaObj: ObjectExpression;
  try {
    const tokens = tokenizer(text, opts);
    const hdr = [tokTypes._export, tokTypes._const, tokTypes.name, tokTypes.eq, tokTypes.braceL];
    const start = hdr.map(() => tokens.getToken());
    if (
      !start[2] ||
      !start[4] ||
      start.some((t, i) => t.type !== hdr[i]) ||
      text.slice(start[2].start, start[2].end) !== 'meta'
    ) {
      invalidInput(
        '工作流脚本的第一条语句必须是 `export const meta = { name, description, ... }`',
        '/workflow',
      );
    }
    const meta = parseExpressionAt(text, start[4].start, opts);
    if (meta.type !== 'ObjectExpression') invalidInput('meta 只能包含字面量字段', '/workflow');
    const next = tokenizer(text.slice(meta.end), opts).getToken();
    if (
      next.type !== tokTypes.semi &&
      next.type !== tokTypes.eof &&
      !/[\n\r\u2028\u2029]/.test(text.slice(meta.end, meta.end + next.start))
    ) {
      invalidInput('meta 声明未结束', '/workflow');
    }
    metaObj = meta;
  } catch (err) {
    if (err instanceof SyntaxError) invalidInput('工作流脚本的 meta 语法不合法', '/workflow');
    if (err instanceof RangeError) invalidInput('meta 字面量嵌套过深', '/workflow');
    throw err;
  }
  const fields = readMetaFields(metaObj, 0);
  const name = fields.get('name');
  const description = fields.get('description');
  if (name === undefined) invalidInput('meta 缺少 name', '/workflow/name');
  if (description === undefined) invalidInput('meta 缺少 description', '/workflow/description');
  const parsed = parseWithZod(
    agentWorkflowInputSchema,
    { slug: 'workflow', name, description, content: text },
    'meta',
    (f) => f,
    '/workflow/',
  );
  return { name: parsed.name, description: parsed.description };
}

const WREN_MODEL_PATH = /^models\/[^/]+\/metadata\.yml$/;
function checkYaml(content: string, requireMap: boolean): boolean {
  const doc = parseDocument(content);
  if (doc.errors.length || (requireMap && !isMap(doc.contents))) return false;
  try {
    doc.toJS();
    return true;
  } catch {
    return false;
  }
}

export function validateWrenProjectFiles(
  files: Record<string, string>,
): { ok: true } | { ok: false; error: string } {
  const entries: Array<{ path: string; norm: string; content: string }> = [];
  const seen = new Map<string, string>();
  for (const [path, content] of Object.entries(files)) {
    const parts = path.split('/').filter((p) => p && p !== '.');
    const tail = parts.at(-1);
    if (
      !path ||
      path.includes('\x00') ||
      path.includes('\\') ||
      path.startsWith('/') ||
      !parts.length ||
      parts.includes('..') ||
      tail === '.env' ||
      tail === 'profiles.yml'
    ) {
      return { ok: false, error: `文件路径不合法：${path}` };
    }
    const norm = parts.join('/');
    const prev = seen.get(norm);
    if (prev !== undefined) return { ok: false, error: `文件路径冲突：${prev} 与 ${path}` };
    seen.set(norm, path);
    entries.push({ path, norm, content });
  }
  if (!seen.has('wren_project.yml')) return { ok: false, error: '缺少必需文件 wren_project.yml' };
  if (![...seen.keys()].some((n) => WREN_MODEL_PATH.test(n))) {
    return { ok: false, error: '至少需要一个 models/<表>/metadata.yml 模型文件' };
  }
  for (const { path, norm, content } of entries) {
    if (norm === 'wren_project.yml' || WREN_MODEL_PATH.test(norm)) {
      if (!checkYaml(content, true)) return { ok: false, error: `文件 ${path} 不是合法 YAML` };
    } else if (/\.ya?ml$/.test(norm)) {
      if (!checkYaml(content, false)) return { ok: false, error: `文件 ${path} 不是合法 YAML` };
    } else if (norm.endsWith('.json')) {
      try {
        JSON.parse(content);
      } catch {
        return { ok: false, error: `文件 ${path} 不是合法 JSON` };
      }
    }
  }
  return { ok: true };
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
}): WorkspacePlugin {
  const MANIFEST = '.claude-plugin/plugin.json';
  const kept = p.files.filter(
    (f) =>
      (p.allowHooks || (f.path !== 'hooks' && !f.path.startsWith('hooks/'))) &&
      (p.allowMcp || f.path !== '.mcp.json'),
  );
  const mf = kept.find((f) => f.path === MANIFEST);
  const manifest = mf ? parseJsonObj(mf.content) : null;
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
    f.path === MANIFEST && rewrite && manifest
      ? { ...f, content: `${JSON.stringify(manifest, null, 2)}\n` }
      : f,
  );
  const mcpNames = new Set<string>();
  if (p.allowMcp) {
    if (manifest && isRecord(manifest.mcpServers))
      for (const n of Object.keys(manifest.mcpServers)) mcpNames.add(n);
    const mcp = files.find((f) => f.path === '.mcp.json')?.content;
    const obj = mcp !== undefined ? parseJsonObj(mcp) : null;
    const servers = obj ? (obj.mcpServers ?? obj) : null;
    if (isRecord(servers)) for (const n of Object.keys(servers)) mcpNames.add(n);
  }
  return {
    slug: p.slug,
    runtimeName: p.runtimeName,
    skillNames: files.flatMap((f) => {
      const m = /^skills\/([^/]+)\/SKILL\.md$/.exec(f.path);
      return m?.[1] ? [m[1]] : [];
    }),
    mcpServerNames: [...mcpNames],
    hasAgents: files.some((f) => /^agents\/.+\.md$/.test(f.path)),
    files,
  };
}
