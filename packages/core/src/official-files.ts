import { type AgentInput, agentInputSchema, effortSchema, slugSchema } from '@agentport/shared';
import { fail } from './errors.js';
import { stripBom } from './frontmatter-scan.js';
import {
  assertAllowedFrontmatterKeys,
  parseMarkdownFrontmatter,
  splitHeading,
} from './markdown-frontmatter.js';

export const GENERATED_SUFFIX_START = '<!-- agentport:generated:start -->';
export const GENERATED_SUFFIX_END = '<!-- agentport:generated:end -->';

export function escapeGeneratedBoundaryLines(content: string): string {
  return content
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      return trimmed === GENERATED_SUFFIX_START || trimmed === GENERATED_SUFFIX_END
        ? line.replace(trimmed, `\\${trimmed}`)
        : line;
    })
    .join('\n');
}

function terminalGeneratedSuffixStart(text: string): number | null {
  let end = text.length;
  while (end > 0 && (text[end - 1] === '\n' || text[end - 1] === ' ' || text[end - 1] === '\t'))
    end--;
  const lastNl = text.lastIndexOf('\n', end - 1);
  if (text.slice(lastNl + 1, end).trim() !== GENERATED_SUFFIX_END) return null;
  let pos = lastNl;
  while (pos >= 0) {
    const prevNl = pos === 0 ? -1 : text.lastIndexOf('\n', pos - 1);
    if (text.slice(prevNl + 1, pos).trim() === GENERATED_SUFFIX_START) return prevNl + 1;
    pos = prevNl;
  }
  return null;
}

export function parseClaudeMd(content: string): { name: string; systemPrompt: string } {
  const text = stripBom(content).replace(/\r\n/g, '\n');
  const firstLine = text.split('\n', 1)[0] ?? '';
  const heading = /^#[ \t]+(.+?)[ \t]*$/.exec(firstLine);
  if (!heading?.[1]) {
    fail('INVALID_INPUT', 'CLAUDE.md 必须以一行 `# 智能体名称` 开头', { path: '/CLAUDE.md' });
  }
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

interface ParsedChildAgent {
  slug: string;
  name: string;
  description: string;
  model: string;
  maxTurns: number;
  effort?: NonNullable<AgentInput['effort']>;
  skills: string[];
  mcpServers: string[];
  disallowedTools: string[];
  systemPrompt: string;
}

export const CHILD_AGENT_FRONTMATTER_KEYS: ReadonlySet<string> = new Set([
  'name',
  'description',
  'model',
  'maxTurns',
  'effort',
  'skills',
  'disallowedTools',
  'mcpServers',
  'memory',
]);
const RULE_FRONTMATTER_KEYS: ReadonlySet<string> = new Set(['paths']);
const OUTPUT_STYLE_FRONTMATTER_KEYS: ReadonlySet<string> = new Set([
  'name',
  'description',
  'keep-coding-instructions',
]);

export function assertProjectMemory(value: unknown, label: string, path: string): void {
  if (value === undefined || value === 'project') return;
  fail(
    'INVALID_INPUT',
    `${label}的 memory 仅支持 project；user 与 local 未纳入平台的挂载与导出契约`,
    { path },
  );
}

function stringList(value: unknown, fileLabel: string, field: string, path: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    fail('INVALID_INPUT', `${fileLabel}的 ${field} 必须是字符串列表`, { path });
  }
  return value as string[];
}

function assertOnlyKeys(
  fields: Map<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
  path: string,
) {
  assertAllowedFrontmatterKeys(fields, allowed, (unknown) =>
    fail('INVALID_INPUT', `${label}含不支持的字段：${unknown.join('、')}`, {
      path: `${path}/${unknown[0]}`,
    }),
  );
}

export function parseChildAgentMd(content: string, path: string): ParsedChildAgent {
  const { fields, body } = parseMarkdownFrontmatter(content, '子智能体文件', path, {
    maxBytes: 200_000,
  });
  assertOnlyKeys(fields, CHILD_AGENT_FRONTMATTER_KEYS, '子智能体文件', path);
  assertProjectMemory(fields.get('memory'), '子智能体文件', `${path}/memory`);

  const name = fields.get('name');
  if (typeof name !== 'string' || !slugSchema.safeParse(name).success) {
    fail('INVALID_INPUT', '子智能体文件的 name 必须是合法 slug', { path: `${path}/name` });
  }
  const model = fields.get('model');
  if (typeof model !== 'string' || model.trim() === '' || model === 'inherit') {
    fail('INVALID_INPUT', '子智能体文件的 model 必须是非空模型名', { path: `${path}/model` });
  }
  const maxTurns = fields.get('maxTurns');
  if (maxTurns !== undefined && (!Number.isInteger(maxTurns) || (maxTurns as number) <= 0)) {
    fail('INVALID_INPUT', '子智能体文件的 maxTurns 必须是正整数', { path: `${path}/maxTurns` });
  }
  const description = fields.get('description');
  const effort = fields.get('effort');
  const effortLevel = effortSchema.options.find((level) => level === effort);
  if (effort !== undefined && effortLevel === undefined) {
    fail('INVALID_INPUT', '子智能体文件的 effort 取值不合法', { path: `${path}/effort` });
  }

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
  if (prompt === '' && suffixStart === null)
    fail('INVALID_INPUT', '子智能体文件的正文不能为空', { path });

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

export function parseRuleMd(content: string, slug: string, path: string) {
  const text = stripBom(content);
  if (!/^---[ \t]*\r?\n/.test(text)) return { slug, content: text.trim(), globs: '' };
  const { fields, body } = parseMarkdownFrontmatter(text, '规则文件', path);
  assertOnlyKeys(fields, RULE_FRONTMATTER_KEYS, '规则文件', path);
  return {
    slug,
    content: body.trim(),
    globs: stringList(fields.get('paths'), '规则文件', 'paths', path).join(', '),
  };
}

export function parseOutputStyleMd(content: string, slug: string, path: string) {
  const { fields, body } = parseMarkdownFrontmatter(content, '输出风格文件', path);
  assertOnlyKeys(fields, OUTPUT_STYLE_FRONTMATTER_KEYS, '输出风格文件', path);
  const name = fields.get('name');
  if (name !== undefined && name !== slug) {
    fail('INVALID_INPUT', '输出风格文件的 name 必须与文件名一致', { path: `${path}/name` });
  }
  const description = fields.get('description');
  const keep = fields.get('keep-coding-instructions');
  if (keep !== undefined && typeof keep !== 'boolean') {
    fail('INVALID_INPUT', 'keep-coding-instructions 必须是布尔值', {
      path: `${path}/keep-coding-instructions`,
    });
  }
  return {
    slug,
    description: typeof description === 'string' ? description : '',
    keepCodingInstructions: keep === true,
    body: body.trim(),
  };
}
