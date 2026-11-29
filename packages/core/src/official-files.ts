import * as s from '@agentport/shared';
import { isAlias, isMap, parseDocument, visit } from 'yaml';
import { invalidInput } from './errors.js';
import { isRecord } from './record.js';

export const GENERATED_SUFFIX_START = '<!-- agentport:generated:start -->';
export const GENERATED_SUFFIX_END = '<!-- agentport:generated:end -->';
export const stripBom = (text: string) => text.replace(/^\uFEFF/, '');

function splitFrontmatter(
  text: string,
): { kind: 'ok'; frontmatter: string; body: string } | { kind: 'missingOpen' | 'missingClose' } {
  const openingEnd = text.indexOf('\n');
  const opening = (openingEnd === -1 ? text : text.slice(0, openingEnd)).replace(/\r$/, '');
  if (!/^---[ \t]*$/.test(opening)) return { kind: 'missingOpen' };
  for (let start = openingEnd + 1; start <= text.length; ) {
    const nl = text.indexOf('\n', start);
    const end = nl === -1 ? text.length : nl;
    if (/^---[ \t]*$/.test(text.slice(start, end).replace(/\r$/, '')))
      return {
        kind: 'ok',
        frontmatter: text.slice(openingEnd + 1, start),
        body: nl === -1 ? '' : text.slice(nl + 1),
      };
    if (nl === -1) break;
    start = nl + 1;
  }
  return { kind: 'missingClose' };
}

function splitHeading(body: string): { body: string; displayName?: string } {
  const lines = body.split('\n');
  const first = lines.findIndex((line) => line.trim() !== '');
  const heading = first === -1 ? null : /^#[ \t]+(.+?)[ \t]*\r?$/.exec(lines[first] ?? '');
  if (!heading?.[1]?.trim()) return { body };
  lines.splice(first, 1);
  return { body: lines.join('\n'), displayName: heading[1].trim() };
}

export type FrontmatterParseResult =
  | { kind: 'ok'; fields: Map<unknown, unknown>; body: string }
  | { kind: 'missingOpen' | 'missingClose' | 'notMap' | 'hasAnchor'; text: string }
  | { kind: 'invalidYaml'; text: string; message: string }
  | { kind: 'toJsError'; text: string; error: unknown };

export function parseYamlFrontmatter(
  content: string,
  options?: { rejectAnchors?: boolean },
): FrontmatterParseResult {
  const text = stripBom(content);
  const scanned = splitFrontmatter(text);
  if (scanned.kind !== 'ok') return { kind: scanned.kind, text };
  const doc = parseDocument(scanned.frontmatter, { schema: 'core', uniqueKeys: true });
  if (doc.errors[0]) return { kind: 'invalidYaml', text, message: doc.errors[0].message };
  if (!isMap(doc.contents)) return { kind: 'notMap', text };
  if (options?.rejectAnchors) {
    let hasAnchor = false;
    visit(doc, {
      Node: (_k, n) => {
        if (isAlias(n) || n.anchor) hasAnchor = true;
      },
    });
    if (hasAnchor) return { kind: 'hasAnchor', text };
  }
  try {
    const fields = doc.toJS(
      options?.rejectAnchors ? { mapAsMap: true, maxAliasCount: 0 } : { mapAsMap: true },
    ) as Map<unknown, unknown>;
    return { kind: 'ok', fields, body: scanned.body };
  } catch (error) {
    return { kind: 'toJsError', text, error };
  }
}

function parseMarkdownFrontmatter(
  content: string,
  label: string,
  path: string,
  allowed: ReadonlySet<string>,
  maxBytes = s.MARKDOWN_FILE_MAX_BYTES,
) {
  const text = stripBom(content);
  if (new TextEncoder().encode(text).length > maxBytes)
    invalidInput(`${label} 超过 ${maxBytes} 字节上限`, path);
  const parsed = parseYamlFrontmatter(text, { rejectAnchors: true });
  if (parsed.kind === 'toJsError') throw parsed.error;
  if (parsed.kind !== 'ok') {
    const msgs = {
      missingOpen: '必须以 --- 开头',
      missingClose: '的 frontmatter 缺少闭合的 ---',
      invalidYaml: `的 frontmatter 不是合法 YAML：${parsed.kind === 'invalidYaml' ? parsed.message : ''}`,
      notMap: '的 frontmatter 必须是 YAML 映射',
      hasAnchor: '不支持 YAML 锚点或别名',
    };
    invalidInput(`${label} ${msgs[parsed.kind]}`, path);
  }
  for (const key of parsed.fields.keys())
    if (typeof key !== 'string') invalidInput(`${label} 的 frontmatter 键必须是字符串`, path);
  const fields = parsed.fields as Map<string, unknown>;
  const unknown = [...fields.keys()].filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    const isTop = path === '/agentMd' || path === '/skillMd';
    const msg = isTop
      ? `不支持的${label === 'SKILL.md' ? ' SKILL.md ' : '智能体'}前置字段：${unknown.join('、')}（可能改变运行时行为）`
      : `${label}含不支持的字段：${unknown.join('、')}`;
    invalidInput(msg, path === '/skillMd' ? '/skillMd' : `${isTop ? '' : path}/${unknown[0]}`);
  }
  return { fields, body: parsed.body };
}

export const escapeGeneratedBoundaryLines = (content: string) =>
  content
    .split('\n')
    .map((l) => {
      const t = l.trim();
      return t === GENERATED_SUFFIX_START || t === GENERATED_SUFFIX_END
        ? l.replace(t, `\\${t}`)
        : l;
    })
    .join('\n');

function terminalGeneratedSuffixStart(text: string): number | null {
  let end = text.length;
  while (end > 0 && (text[end - 1] === '\n' || text[end - 1] === ' ' || text[end - 1] === '\t'))
    end--;
  const lastNl = text.lastIndexOf('\n', end - 1);
  if (text.slice(lastNl + 1, end).trim() !== GENERATED_SUFFIX_END) return null;
  for (let pos = lastNl; pos >= 0; ) {
    const prevNl = pos === 0 ? -1 : text.lastIndexOf('\n', pos - 1);
    if (text.slice(prevNl + 1, pos).trim() === GENERATED_SUFFIX_START) return prevNl + 1;
    pos = prevNl;
  }
  return null;
}

export function parseClaudeMd(content: string) {
  const text = stripBom(content).replace(/\r\n/g, '\n');
  const firstLine = text.split('\n', 1)[0] ?? '';
  const heading = /^#[ \t]+(.+?)[ \t]*$/.exec(firstLine);
  if (!heading?.[1]) invalidInput('CLAUDE.md 必须以一行 `# 智能体名称` 开头', '/CLAUDE.md');
  const afterHeading = text.slice(firstLine.length + 1);
  const suffixStart = terminalGeneratedSuffixStart(afterHeading);
  return {
    name: heading[1].trim(),
    systemPrompt: afterHeading
      .slice(0, suffixStart ?? afterHeading.length)
      .replace(/^\r?\n/, '')
      .trim(),
  };
}

export const CHILD_AGENT_FRONTMATTER_KEYS: ReadonlySet<string> = new Set(
  'name description model maxTurns effort skills disallowedTools mcpServers memory'.split(' '),
);
const RULE_KEYS: ReadonlySet<string> = new Set(['paths']);
const STYLE_KEYS: ReadonlySet<string> = new Set([
  'name',
  'description',
  'keep-coding-instructions',
]);
const AGENT_KEYS = new Set('name description model maxTurns effort memory'.split(' '));
const SKILL_KEYS = new Set('name description license compatibility metadata'.split(' '));

const assertProjectMemory = (value: unknown, label: string, path: string) => {
  if (value !== undefined && value !== 'project')
    invalidInput(
      `${label}的 memory 仅支持 project；user 与 local 未纳入平台的挂载与导出契约`,
      path,
    );
};
const stringList = (value: unknown, fileLabel: string, field: string, path: string) => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string'))
    invalidInput(`${fileLabel}的 ${field} 必须是字符串列表`, path);
  return value as string[];
};

export function parseChildAgentMd(content: string, path: string) {
  const { fields, body } = parseMarkdownFrontmatter(
    content,
    '子智能体文件',
    path,
    CHILD_AGENT_FRONTMATTER_KEYS,
    200_000,
  );
  assertProjectMemory(fields.get('memory'), '子智能体文件', `${path}/memory`);

  const name = fields.get('name');
  if (typeof name !== 'string' || !s.slugSchema.safeParse(name).success)
    invalidInput('子智能体文件的 name 必须是合法 slug', `${path}/name`);
  const model = fields.get('model');
  if (typeof model !== 'string' || model.trim() === '' || model === 'inherit')
    invalidInput('子智能体文件的 model 必须是非空模型名', `${path}/model`);
  const maxTurns = fields.get('maxTurns');
  if (maxTurns !== undefined && (!Number.isInteger(maxTurns) || (maxTurns as number) <= 0))
    invalidInput('子智能体文件的 maxTurns 必须是正整数', `${path}/maxTurns`);
  const description = fields.get('description');
  const effort = fields.get('effort');
  const effortLevel = s.effortSchema.options.find((level) => level === effort);
  if (effort !== undefined && effortLevel === undefined)
    invalidInput('子智能体文件的 effort 取值不合法', `${path}/effort`);

  const text = body.replace(/\r\n/g, '\n');
  const suffixStart = terminalGeneratedSuffixStart(text);
  const { body: rest, displayName } = splitHeading(text.slice(0, suffixStart ?? text.length));
  let prompt = rest.replace(/^(?:[ \t]*\n)+/, '');
  if (displayName !== undefined && typeof description === 'string') {
    const paragraph = description.replace(/\r\n/g, '\n');
    if (prompt.replace(/\n+$/, '') === paragraph) prompt = '';
    else if (prompt.startsWith(`${paragraph}\n\n`)) prompt = prompt.slice(paragraph.length + 2);
  }
  prompt = prompt.trim();
  if (prompt === '' && suffixStart === null) invalidInput('子智能体文件的正文不能为空', path);

  return {
    slug: name,
    name: displayName ?? name,
    description: typeof description === 'string' ? description : '',
    model,
    maxTurns:
      (maxTurns as number | undefined) ?? s.agentInputSchema.shape.maxTurns.parse(undefined),
    ...(effortLevel !== undefined && { effort: effortLevel }),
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

export function parseRuleMd(content: string, slug: string, path: string) {
  const text = stripBom(content);
  if (!/^---[ \t]*\r?\n/.test(text)) return { slug, content: text.trim(), globs: '' };
  const { fields, body } = parseMarkdownFrontmatter(text, '规则文件', path, RULE_KEYS);
  return {
    slug,
    content: body.trim(),
    globs: stringList(fields.get('paths'), '规则文件', 'paths', path).join(', '),
  };
}

export function parseOutputStyleMd(content: string, slug: string, path: string) {
  const { fields, body } = parseMarkdownFrontmatter(content, '输出风格文件', path, STYLE_KEYS);
  const name = fields.get('name');
  if (name !== undefined && name !== slug)
    invalidInput('输出风格文件的 name 必须与文件名一致', `${path}/name`);
  const description = fields.get('description');
  const keep = fields.get('keep-coding-instructions');
  if (keep !== undefined && typeof keep !== 'boolean')
    invalidInput('keep-coding-instructions 必须是布尔值', `${path}/keep-coding-instructions`);
  return {
    slug,
    description: typeof description === 'string' ? description : '',
    keepCodingInstructions: keep === true,
    body: body.trim(),
  };
}

function invalidZodField(
  error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] },
  label: string,
  bodyField?: string,
): never {
  const issue = error.issues[0];
  const raw = String(issue?.path[0] ?? 'name');
  const field = raw === 'slug' ? 'name' : bodyField && raw === bodyField ? 'body' : raw;
  invalidInput(`${label}的 ${field} 无效：${issue?.message ?? '字段不合法'}`, `/${field}`);
}

export function parseAgentMd(content: string): { agent: s.AgentInput; warnings: string[] } {
  const { fields, body: rawBody } = parseMarkdownFrontmatter(
    content,
    '智能体文件',
    '/agentMd',
    AGENT_KEYS,
  );
  assertProjectMemory(fields.get('memory'), '智能体文件', '/memory');
  const [name, description, model] = [
    fields.get('name'),
    fields.get('description'),
    fields.get('model'),
  ];
  if (typeof description !== 'string' || description.trim() === '')
    invalidInput('智能体文件的 description 不能为空', '/description');
  if (model !== undefined) {
    if (typeof model !== 'string' || model.trim() === '')
      invalidInput('智能体文件的 model 必须是非空字符串', '/model');
    if (model === 'inherit')
      invalidInput(
        '智能体文件的 model 不支持 inherit（导入的是根智能体，无父会话可继承）',
        '/model',
      );
  }
  const body = rawBody.trim();
  if (body === '') invalidInput('智能体文件的正文（系统提示）不能为空', '/body');
  const parsed = s.agentInputSchema.safeParse({
    slug: name,
    name,
    description,
    ...(model !== undefined && { model }),
    systemPrompt: body,
    maxTurns: fields.get('maxTurns'),
    effort: fields.get('effort'),
  });
  if (!parsed.success) invalidZodField(parsed.error, '智能体文件', 'systemPrompt');
  return {
    agent: parsed.data,
    warnings: ['仅导入角色定义；平台运行限制与权限采用默认值，请检查后运行。'],
  };
}

export interface SkillProvenance {
  license?: string;
  compatibility?: string;
  metadata?: Record<string, unknown>;
}
export type ParsedSkill = s.SkillInput & SkillProvenance;

function plainValue(value: unknown, keyPath: string): unknown {
  if (value instanceof Map)
    return Object.fromEntries(
      [...value].map(([k, item]) => [String(k), plainValue(item, `${keyPath}.${String(k)}`)]),
    );
  if (Array.isArray(value)) return value.map((item, i) => plainValue(item, `${keyPath}[${i}]`));
  if (typeof value === 'number' && !Number.isFinite(value))
    invalidInput(`SKILL.md 的 ${keyPath} 必须是有限数字`, '/metadata');
  return value;
}

function provenanceOf(fields: Map<string, unknown>): SkillProvenance {
  const provenance: SkillProvenance = {};
  for (const key of ['license', 'compatibility'] as const) {
    const value = fields.get(key);
    if (value === undefined) continue;
    if (typeof value !== 'string') invalidInput(`SKILL.md 的 ${key} 必须是字符串`, `/${key}`);
    if (value.length > 200) invalidInput(`SKILL.md 的 ${key} 不能超过 200 个字符`, `/${key}`);
    provenance[key] = value;
  }
  const metadata = fields.get('metadata');
  if (metadata !== undefined) {
    const plain = plainValue(metadata, 'metadata');
    if (!isRecord(plain)) invalidInput('SKILL.md 的 metadata 必须是映射', '/metadata');
    provenance.metadata = plain;
  }
  return provenance;
}

export function parseSkillMd(
  content: string,
  options?: { slug?: string },
): { skill: ParsedSkill; warnings: string[] } {
  const { fields, body: rawBody } = parseMarkdownFrontmatter(
    content,
    'SKILL.md',
    '/skillMd',
    SKILL_KEYS,
  );
  const { body: instructions, displayName } = splitHeading(rawBody);
  const rawName = fields.get('name');
  const parsed = s.skillInputSchema.safeParse({
    slug: options?.slug ?? rawName,
    name: displayName ?? rawName,
    description: fields.get('description'),
    body: instructions.trim(),
  });
  if (!parsed.success) invalidZodField(parsed.error, 'SKILL.md');
  const { slug, name, description, body } = parsed.data;
  return { skill: { slug, name, description, body, ...provenanceOf(fields) }, warnings: [] };
}

function slugify(value: string, fallback: string) {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  return (
    cleaned === '' ? fallback : /^[a-z0-9]/.test(cleaned) ? cleaned : `skill-${cleaned}`
  ).slice(0, 64);
}

export function buildSkillDraft(input: {
  agentName: string;
  runId: string;
  steps: Array<{ kind: 'user' | 'assistant' | 'tool'; text?: string; name?: string | null }>;
}) {
  const byKind = (k: 'user' | 'assistant') =>
    input.steps.flatMap((st) => (st.kind === k && st.text?.trim() ? [st.text.trim()] : []));
  const prompt = byKind('user')[0] ?? '';
  const assistantText = byKind('assistant').join('\n\n');
  const tools = [
    ...new Set(input.steps.flatMap((st) => (st.kind === 'tool' && st.name ? [st.name] : []))),
  ];
  const task =
    (prompt.split('\n').find((l) => l.trim() !== '') ?? prompt).trim() || `运行 ${input.runId}`;
  const name = `${input.agentName} · ${task}`.slice(0, 120);
  const description =
    (task.length > 140 ? `${task.slice(0, 137)}…` : task) || '从一次运行沉淀的技能';
  const sections = ['## 适用场景', prompt || '（原始任务已不可用）'];
  if (tools.length > 0) sections.push('## 使用到的工具', tools.map((t) => `- \`${t}\``).join('\n'));
  if (assistantText)
    sections.push(
      '## 参考做法',
      assistantText.length > 4000 ? `${assistantText.slice(0, 4000)}…` : assistantText,
    );
  return {
    slug: slugify(`${input.agentName}-${task}`, `run-${input.runId.slice(-8)}`),
    name,
    description,
    body: `# ${name}\n\n${sections.join('\n\n')}\n`,
  };
}
