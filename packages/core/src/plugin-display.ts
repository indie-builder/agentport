import { errorText, MARKDOWN_FILE_MAX_BYTES } from '@agentport/shared';
import { isAlias, isMap, parseDocument, visit } from 'yaml';
import { invalidInput } from './errors.js';

export const stripBom = (text: string): string => text.replace(/^\uFEFF/, '');

const utf8Encoder = new TextEncoder();

export function splitHeading(body: string): { body: string; displayName?: string } {
  const lines = body.split('\n');
  const first = lines.findIndex((line) => line.trim() !== '');
  const heading = first === -1 ? null : /^#[ \t]+(.+?)[ \t]*\r?$/.exec(lines[first] ?? '');
  if (!heading?.[1]?.trim()) return { body };
  lines.splice(first, 1);
  return { body: lines.join('\n'), displayName: heading[1].trim() };
}

function splitFrontmatter(text: string) {
  const openingEnd = text.indexOf('\n');
  const opening = (openingEnd === -1 ? text : text.slice(0, openingEnd)).replace(/\r$/, '');
  if (!/^---[ \t]*$/.test(opening)) return { kind: 'missingOpen' as const };
  let start = openingEnd + 1;
  while (start <= text.length) {
    const end = text.indexOf('\n', start);
    const lineEnd = end === -1 ? text.length : end;
    if (/^---[ \t]*$/.test(text.slice(start, lineEnd).replace(/\r$/, ''))) {
      return {
        kind: 'ok' as const,
        frontmatter: text.slice(openingEnd + 1, start),
        body: end === -1 ? '' : text.slice(end + 1),
      };
    }
    if (end === -1) break;
    start = end + 1;
  }
  return { kind: 'missingClose' as const };
}

type FrontmatterResult =
  | { kind: 'ok'; fields: Map<unknown, unknown>; body: string }
  | { kind: 'missingOpen' | 'missingClose' | 'notMap' | 'hasAnchor'; text: string }
  | { kind: 'invalidYaml'; text: string; message: string }
  | { kind: 'toJsError'; text: string; error: unknown };

function parseYamlFrontmatter(
  content: string,
  options?: { rejectAnchors?: boolean },
): FrontmatterResult {
  const text = stripBom(content);
  const scanned = splitFrontmatter(text);
  if (scanned.kind !== 'ok') return { kind: scanned.kind, text };
  const doc = parseDocument(scanned.frontmatter, { schema: 'core', uniqueKeys: true });
  const yamlError = doc.errors[0];
  if (yamlError) return { kind: 'invalidYaml', text, message: yamlError.message };
  if (!isMap(doc.contents)) return { kind: 'notMap', text };
  if (options?.rejectAnchors) {
    let hasAnchor = false;
    visit(doc, {
      Node: (_k, node) => {
        if (isAlias(node) || node.anchor) hasAnchor = true;
      },
    });
    if (hasAnchor) return { kind: 'hasAnchor', text };
  }
  try {
    const jsOpts = options?.rejectAnchors
      ? { mapAsMap: true, maxAliasCount: 0 }
      : { mapAsMap: true };
    return { kind: 'ok', fields: doc.toJS(jsOpts) as Map<unknown, unknown>, body: scanned.body };
  } catch (error) {
    return { kind: 'toJsError', text, error };
  }
}

export function parseMarkdownFrontmatter(
  content: string,
  label: string,
  path: string,
  options?: { maxBytes?: number },
): { fields: Map<string, unknown>; body: string } {
  const maxBytes = options?.maxBytes ?? MARKDOWN_FILE_MAX_BYTES;
  const text = stripBom(content);
  if (utf8Encoder.encode(text).byteLength > maxBytes) {
    invalidInput(`${label} 超过 ${maxBytes} 字节上限`, path);
  }
  const parsed = parseYamlFrontmatter(text, { rejectAnchors: true });
  if (parsed.kind === 'toJsError') throw parsed.error;
  if (parsed.kind !== 'ok') {
    const msgs = {
      missingOpen: `${label} 必须以 --- 开头`,
      missingClose: `${label} 的 frontmatter 缺少闭合的 ---`,
      invalidYaml: `${label} 的 frontmatter 不是合法 YAML：${parsed.kind === 'invalidYaml' ? parsed.message : ''}`,
      notMap: `${label} 的 frontmatter 必须是 YAML 映射`,
      hasAnchor: `${label} 不支持 YAML 锚点或别名`,
    };
    invalidInput(msgs[parsed.kind], path);
  }
  for (const key of parsed.fields.keys()) {
    if (typeof key !== 'string') invalidInput(`${label} 的 frontmatter 键必须是字符串`, path);
  }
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
  const issue =
    parsed.kind === 'toJsError'
      ? `frontmatter 无法读取：${errorText(parsed.error)}`
      : parsed.kind === 'invalidYaml'
        ? `frontmatter 不是合法 YAML：${parsed.message}`
        : parsed.kind === 'missingClose'
          ? 'frontmatter 缺少闭合的 ---'
          : parsed.kind === 'notMap'
            ? 'frontmatter 必须是 YAML 映射'
            : parsed.kind === 'hasAnchor'
              ? 'frontmatter 不支持 YAML 锚点或别名'
              : undefined;
  return {
    name: fallbackName,
    description: '',
    body: parsed.text,
    ...(issue === undefined ? {} : { issue }),
  };
}
