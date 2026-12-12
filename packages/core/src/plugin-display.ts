import { errorText, MARKDOWN_FILE_MAX_BYTES } from '@agentport/shared';
import { isAlias, isMap, parseDocument, visit } from 'yaml';

import { invalidInput } from './errors.js';

export const stripBom = (text: string) => text.replace(/^\uFEFF/, '');

export function splitHeading(body: string): { body: string; displayName?: string } {
  const lines = body.split('\n');
  const first = lines.findIndex((line) => line.trim() !== '');
  const title = first === -1 ? '' : (/^#[ \t]+(.+?)[ \t]*\r?$/.exec(lines[first] ?? '')?.[1]?.trim() ?? '');
  if (!title) return { body };
  lines.splice(first, 1);
  return { body: lines.join('\n'), displayName: title };
}
export function splitFrontmatter(text: string) {
  const open = /^---[ \t]*\r?\n/.exec(text);
  if (!open) return { kind: 'missingOpen' as const };
  const rest = text.slice(open[0].length);
  const close = /(?:^|\n)---[ \t]*\r?(?:\n|$)/.exec(rest);
  if (!close) return { kind: 'missingClose' as const };
  return {
    kind: 'ok' as const,
    frontmatter: rest.slice(0, close.index + (close[0].startsWith('\n') ? 1 : 0)),
    body: rest.slice(close.index + close[0].length),
  };
}

type FrontmatterResult =
  | { kind: 'ok'; fields: Map<unknown, unknown>; body: string }
  | { kind: 'missingOpen' | 'missingClose' | 'notMap' | 'hasAnchor'; text: string }
  | { kind: 'invalidYaml'; text: string; message: string }
  | { kind: 'toJsError'; text: string; error: unknown };

function parseYamlFrontmatter(content: string, rejectAnchors = false): FrontmatterResult {
  const text = stripBom(content);
  const scanned = splitFrontmatter(text);
  if (scanned.kind !== 'ok') return { kind: scanned.kind, text };
  const doc = parseDocument(scanned.frontmatter, { schema: 'core', uniqueKeys: true });
  if (doc.errors[0]) return { kind: 'invalidYaml', text, message: doc.errors[0].message };
  if (!isMap(doc.contents)) return { kind: 'notMap', text };
  if (rejectAnchors) {
    let hasAnchor = false;
    visit(doc, { Node: (_k, node) => void (hasAnchor ||= isAlias(node) || Boolean(node.anchor)) });
    if (hasAnchor) return { kind: 'hasAnchor', text };
  }
  try {
    const fields = doc.toJS({ mapAsMap: true, ...(rejectAnchors && { maxAliasCount: 0 }) }) as Map<unknown, unknown>;
    return { kind: 'ok', fields, body: scanned.body };
  } catch (error) {
    return { kind: 'toJsError', text, error };
  }
}

const FM_STATIC_ISSUES = {
  missingClose: 'frontmatter 缺少闭合的 ---',
  notMap: 'frontmatter 必须是 YAML 映射',
  hasAnchor: 'frontmatter 不支持 YAML 锚点或别名',
} as const;
const fmIssueText = (p: Exclude<FrontmatterResult, { kind: 'ok' }>): string | undefined =>
  p.kind === 'missingOpen'
    ? undefined
    : p.kind === 'toJsError'
      ? `frontmatter 无法读取：${errorText(p.error)}`
      : p.kind === 'invalidYaml'
        ? `frontmatter 不是合法 YAML：${p.message}`
        : FM_STATIC_ISSUES[p.kind];

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

export function parseMarkdownFrontmatter(
  content: string,
  label: string,
  path: string,
  options?: { maxBytes?: number },
): { fields: Map<string, unknown>; body: string } {
  const maxBytes = options?.maxBytes ?? MARKDOWN_FILE_MAX_BYTES;
  const text = stripBom(content);
  if (utf8ByteLength(text) > maxBytes) invalidInput(`${label} 超过 ${maxBytes} 字节上限`, path);
  const parsed = parseYamlFrontmatter(text, true);
  if (parsed.kind === 'toJsError') throw parsed.error;
  if (parsed.kind !== 'ok') {
    if (parsed.kind === 'missingOpen') invalidInput(`${label} 必须以 --- 开头`, path);
    if (parsed.kind === 'hasAnchor') invalidInput(`${label} 不支持 YAML 锚点或别名`, path);
    invalidInput(`${label} 的 ${fmIssueText(parsed) ?? ''}`, path);
  }
  for (const key of parsed.fields.keys())
    if (typeof key !== 'string') invalidInput(`${label} 的 frontmatter 键必须是字符串`, path);
  return { fields: parsed.fields as Map<string, unknown>, body: parsed.body };
}

export function readPluginMarkdown(
  content: string,
  fallbackName: string,
): { name: string; description: string; body: string; issue?: string } {
  const parsed = parseYamlFrontmatter(content);
  if (parsed.kind === 'ok') {
    const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
    return {
      name: str(parsed.fields.get('name')) || fallbackName,
      description: str(parsed.fields.get('description')),
      body: parsed.body,
    };
  }
  const issue = fmIssueText(parsed);
  return { name: fallbackName, description: '', body: parsed.text, ...(issue !== undefined && { issue }) };
}
