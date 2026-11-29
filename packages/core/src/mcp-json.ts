import * as s from '@agentport/shared';
import {
  type Expression,
  type ObjectExpression,
  parseExpressionAt,
  type SpreadElement,
  tokenizer,
  tokTypes,
} from 'acorn';
import * as Bun from 'bun';
import { isMap, parseDocument } from 'yaml';
import type { z } from 'zod';
import { invalidInput } from './errors.js';
import { stripBom } from './official-files.js';
import { isRecord } from './record.js';

export const sha256Hex = (data: Uint8Array | string) =>
  new Bun.CryptoHasher('sha256').update(data).digest('hex');
export const hashMcpToken = (token: string) =>
  new Bun.CryptoHasher('sha256').update(token).digest('base64url');

export function canonicalJson(value: unknown): string {
  const normalize = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(normalize)
      : v !== null && typeof v === 'object'
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, normalize((v as Record<string, unknown>)[k])]),
          )
        : v;
  return JSON.stringify(normalize(JSON.parse(JSON.stringify(value) ?? 'null')));
}

const zhWordSegmenter = new Intl.Segmenter('zh', { granularity: 'word' });
export function segmentForSearch(text: string) {
  const words: string[] = [];
  for (const segment of zhWordSegmenter.segment(text))
    if (segment.isWordLike) words.push(segment.segment);
  return words.join(' ');
}

type ProviderRoute = { id: string; baseUrl: string };
export const ANTHROPIC_DEFAULT_BASE_URL = 'https://api.anthropic.com';
export const envProviderDestination = (baseUrl?: string) => ({
  id: 'env' as const,
  baseUrl: baseUrl || ANTHROPIC_DEFAULT_BASE_URL,
});
export const providerRouteDestination = (provider: ProviderRoute) =>
  `provider:${provider.id}:${sha256Hex(provider.baseUrl).slice(0, 16)}`;
export const providerRouteMatches = (destination: string, provider: ProviderRoute) =>
  destination === providerRouteDestination(provider);

const MCP_JSON_MAX_BYTES = 1_048_576;
const MCP_JSON_MAX_SERVERS = 100;
const ENTRY_FIELDS = new Set(['type', 'command', 'args', 'env', 'url', 'headers']);
const safeNames = (keys: string[]) => {
  const names = keys.filter((k) => /^[\w.-]{1,64}$/.test(k));
  return names.length > 0 ? names.join('、') : '（已省略）';
};
const ISSUE_MSG: Record<string, string> = {
  invalid_type: '类型或取值不合法',
  invalid_value: '类型或取值不合法',
  invalid_format: '格式不合法',
  too_small: '长度不合法',
  too_big: '长度不合法',
  invalid_key: '的键名不合法',
};

function describeIssue(issue: z.core.$ZodIssue) {
  const field =
    issue.path
      .flatMap((seg) =>
        typeof seg === 'number'
          ? [`[${seg}]`]
          : typeof seg === 'string' && ENTRY_FIELDS.has(seg)
            ? [seg]
            : [],
      )
      .join('.') || '条目';
  if (issue.code === 'unrecognized_keys') return `${field} 含未知字段：${safeNames(issue.keys)}`;
  return issue.code === 'custom'
    ? `${field}：${issue.message}`
    : `${field} ${ISSUE_MSG[issue.code] ?? '不合法'}`;
}

function parseEntry(name: string, entry: Record<string, unknown>): s.ServerInput {
  if (!s.slugSchema.safeParse(name).success)
    invalidInput('Server 名称只能是 1-64 位小写字母、数字、- 或 _', 'mcpJson');
  if (
    entry.type !== undefined &&
    entry.type !== 'stdio' &&
    entry.type !== 'http' &&
    entry.type !== 'streamable-http'
  )
    invalidInput('type 仅支持 http / streamable-http；stdio 条目省略 type', 'mcpJson');
  const parsed = s.mcpJsonEntrySchema.safeParse(entry);
  if (!parsed.success)
    invalidInput(
      `「${name}」配置不合法：${parsed.error.issues.map(describeIssue).join('；')}`,
      'mcpJson',
    );
  const input = s.serverInputSchema.safeParse({
    ...parsed.data,
    name,
    kind: parsed.data.type === 'stdio' ? 'stdio' : 'http',
    description: '',
  });
  if (!input.success) invalidInput(`「${name}」配置不完整`, 'mcpJson');
  return input.data;
}

export function parseMcpJson(text: string): s.ServerInput[] {
  if (Buffer.byteLength(text, 'utf8') > MCP_JSON_MAX_BYTES)
    invalidInput('文件超过 1 MiB 上限', 'mcpJson');
  let root: unknown;
  try {
    root = JSON.parse(stripBom(text));
  } catch {
    invalidInput('不是合法的 JSON', 'mcpJson');
  }
  if (!isRecord(root)) invalidInput('顶层必须是对象', 'mcpJson');
  const unknownRoot = Object.keys(root).filter((k) => k !== 'mcpServers');
  if (unknownRoot.length > 0) invalidInput(`顶层含未知字段：${safeNames(unknownRoot)}`, 'mcpJson');
  if (!isRecord(root.mcpServers)) invalidInput('缺少 mcpServers 对象', 'mcpJson');
  const entries = Object.entries(root.mcpServers);
  if (entries.length === 0) invalidInput('mcpServers 至少需要一个 Server', 'mcpJson');
  if (entries.length > MCP_JSON_MAX_SERVERS)
    invalidInput(`mcpServers 最多 ${MCP_JSON_MAX_SERVERS} 个 Server`, 'mcpJson');
  return entries.map(([name, entry]) =>
    isRecord(entry) ? parseEntry(name, entry) : invalidInput('Server 条目必须是对象', 'mcpJson'),
  );
}

const MAX_LITERAL_DEPTH = 64;
const LITERAL_ONLY_MESSAGE = 'meta 只能包含字面量字段';
const NESTING_LIMIT_MESSAGE = 'meta 字面量嵌套过深';

function parseMetaObject(text: string): ObjectExpression {
  const options = { ecmaVersion: 'latest', sourceType: 'module', preserveParens: true } as const;
  try {
    const tokens = tokenizer(text, options);
    const header = [tokTypes._export, tokTypes._const, tokTypes.name, tokTypes.eq, tokTypes.braceL];
    const start = header.map(() => tokens.getToken());
    const [, , name, , object] = start;
    if (
      !name ||
      !object ||
      start.some((t, i) => t.type !== header[i]) ||
      text.slice(name.start, name.end) !== 'meta'
    )
      invalidInput(
        '工作流脚本的第一条语句必须是 `export const meta = { name, description, ... }`',
        '/workflow',
      );
    const meta = parseExpressionAt(text, object.start, options);
    if (meta.type !== 'ObjectExpression') invalidInput(LITERAL_ONLY_MESSAGE, '/workflow');
    const next = tokenizer(text.slice(meta.end), options).getToken();
    if (
      next.type !== tokTypes.semi &&
      next.type !== tokTypes.eof &&
      !/[\n\r\u2028\u2029]/.test(text.slice(meta.end, meta.end + next.start))
    )
      invalidInput('meta 声明未结束', '/workflow');
    return meta;
  } catch (error) {
    if (error instanceof SyntaxError) invalidInput('工作流脚本的 meta 语法不合法', '/workflow');
    if (error instanceof RangeError) invalidInput(NESTING_LIMIT_MESSAGE, '/workflow');
    throw error;
  }
}

function readLiteral(node: Expression | SpreadElement | null, depth: number): string | undefined {
  if (depth > MAX_LITERAL_DEPTH) invalidInput(NESTING_LIMIT_MESSAGE, '/workflow');
  switch (node?.type) {
    case 'Literal':
      if (typeof node.value === 'string') return node.value;
      if (node.value === null || typeof node.value === 'number' || typeof node.value === 'boolean')
        return undefined;
      break;
    case 'TemplateLiteral':
      if (node.expressions.length > 0) invalidInput('meta 不支持模板插值', '/workflow');
      return (
        node.quasis[0]?.value.cooked ?? invalidInput('meta 的字符串字面量转义不合法', '/workflow')
      );
    case 'UnaryExpression':
      if (
        (node.operator === '+' || node.operator === '-') &&
        node.argument.type === 'Literal' &&
        typeof node.argument.value === 'number'
      )
        return undefined;
      break;
    case 'ArrayExpression':
      for (const item of node.elements) readLiteral(item, depth + 1);
      return undefined;
    case 'ObjectExpression':
      readFields(node, depth + 1);
      return undefined;
  }
  return invalidInput('meta 只支持字符串、数字、布尔、null 及其数组/对象字面量', '/workflow');
}

function readFields(node: ObjectExpression, depth: number) {
  const fields = new Map<string, string | undefined>();
  for (const prop of node.properties) {
    if (
      prop.type !== 'Property' ||
      prop.kind !== 'init' ||
      prop.computed ||
      prop.method ||
      prop.shorthand
    )
      invalidInput(LITERAL_ONLY_MESSAGE, '/workflow');
    const name =
      prop.key.type === 'Identifier'
        ? prop.key.name
        : prop.key.type === 'Literal'
          ? prop.key.value
          : null;
    if (typeof name !== 'string')
      invalidInput('meta 的对象键必须是标识符或字符串字面量', '/workflow');
    if (fields.has(name)) invalidInput(`meta 的 ${name} 重复`, '/workflow');
    const value = readLiteral(prop.value, depth);
    if (depth === 0 && (name === 'name' || name === 'description') && value === undefined)
      invalidInput(`meta 的 ${name} 必须是字符串字面量`, `/workflow/${name}`);
    fields.set(name, value);
  }
  return fields;
}

export function parseWorkflowMeta(content: string) {
  const text = stripBom(content).replace(/\r\n/g, '\n');
  if (text.length > s.AGENT_WORKFLOW_CONTENT_MAX)
    invalidInput(`工作流脚本不能超过 ${s.AGENT_WORKFLOW_CONTENT_MAX} 个字符`, '/workflow');
  const fields = readFields(parseMetaObject(text), 0);
  const [name, description] = [fields.get('name'), fields.get('description')];
  if (name === undefined) invalidInput('meta 缺少 name', '/workflow/name');
  if (description === undefined) invalidInput('meta 缺少 description', '/workflow/description');
  const parsed = s.agentWorkflowInputSchema.safeParse({
    slug: 'workflow',
    name,
    description,
    content: text,
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = String(issue?.path[0] ?? 'name');
    invalidInput(`meta 的 ${field} 无效：${issue?.message ?? '字段不合法'}`, `/workflow/${field}`);
  }
  return { name: parsed.data.name, description: parsed.data.description };
}

const MODEL_PATH = /^models\/[^/]+\/metadata\.yml$/;
function normalizeSafePath(path: string) {
  if (path === '' || path.includes('\x00') || path.includes('\\') || path.startsWith('/'))
    return null;
  const parts = path.split('/').filter((part) => part !== '' && part !== '.');
  if (parts.length === 0 || parts.some((part) => part === '..')) return null;
  const name = parts.at(-1);
  return name === '.env' || name === 'profiles.yml' ? null : parts.join('/');
}
function isValidYaml(content: string, requireMap: boolean) {
  const doc = parseDocument(content);
  if (doc.errors.length > 0 || (requireMap && !isMap(doc.contents))) return false;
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
  const entries: { path: string; normalized: string; content: string }[] = [];
  const normalizedToPath = new Map<string, string>();
  for (const path of Object.keys(files)) {
    const normalized = normalizeSafePath(path);
    if (normalized === null) return { ok: false, error: `文件路径不合法：${path}` };
    const existing = normalizedToPath.get(normalized);
    if (existing !== undefined) return { ok: false, error: `文件路径冲突：${existing} 与 ${path}` };
    normalizedToPath.set(normalized, path);
    entries.push({ path, normalized, content: files[path] ?? '' });
  }
  if (!normalizedToPath.has('wren_project.yml'))
    return { ok: false, error: '缺少必需文件 wren_project.yml' };
  if (![...normalizedToPath.keys()].some((n) => MODEL_PATH.test(n)))
    return { ok: false, error: '至少需要一个 models/<表>/metadata.yml 模型文件' };
  for (const { path, normalized, content } of entries) {
    if (normalized === 'wren_project.yml' || MODEL_PATH.test(normalized)) {
      if (!isValidYaml(content, true)) return { ok: false, error: `文件 ${path} 不是合法 YAML` };
    } else if (/\.ya?ml$/.test(normalized)) {
      if (!isValidYaml(content, false)) return { ok: false, error: `文件 ${path} 不是合法 YAML` };
    } else if (normalized.endsWith('.json')) {
      try {
        JSON.parse(content);
      } catch {
        return { ok: false, error: `文件 ${path} 不是合法 JSON` };
      }
    }
  }
  return { ok: true };
}
