import { OPENUI_PROMPT_OPTIONS } from './meta.js';
import type { OpenUiToolDescriptor } from './protocol.js';

export * from './definitions.js';
export * from './kit.js';
export * from './meta.js';
export * from './protocol.js';

export const openUiPromptOptions = (
  input: { tools?: OpenUiToolDescriptor[]; extraRules?: string[] } = {},
): {
  inlineMode: true;
  editMode: true;
  examples: string[];
  additionalRules: string[];
  tools?: OpenUiToolDescriptor[];
} => ({
  inlineMode: true,
  editMode: true,
  examples: [...OPENUI_PROMPT_OPTIONS.examples],
  additionalRules: [...OPENUI_PROMPT_OPTIONS.additionalRules, ...(input.extraRules ?? [])],
  ...(input.tools && input.tools.length > 0 ? { tools: input.tools } : {}),
});

export type OpenUiBlockKey = string;
export interface OpenUiSegment {
  kind: 'markdown' | 'openui';
  text: string;
  blockKey?: OpenUiBlockKey;
}

const FENCE_OPEN = /^ {0,3}```(.*)$/;
const OPENUI_LANG = /^(?:openui-lang|openui)[ \t]*$/;
const FENCE_CLOSE = /^ {0,3}```[ \t]*$/;

/** 仅识别不在其他围栏内部的 `openui-lang` / `openui` 围栏；浏览器与服务端共用。 */
export function segmentOpenUi(text: string, streaming = false): OpenUiSegment[] {
  const lines: Array<{ body: string; width: number; start: number }> = [];
  for (let start = 0; start < text.length; ) {
    const raw = /[^\r\n]*(?:\r\n|\n|\r|$)/.exec(text.slice(start))?.[0] ?? '';
    if (raw === '') break;
    lines.push({ body: raw.replace(/\r?\n$|\r$/, ''), width: raw.length, start });
    start += raw.length;
  }
  const segments: OpenUiSegment[] = [];
  let markdownStart = 0;
  let uiCount = 0;
  const flushMarkdown = (end: number) => {
    if (end > markdownStart)
      segments.push({ kind: 'markdown', text: text.slice(markdownStart, end) });
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const open = line ? FENCE_OPEN.exec(line.body) : null;
    if (!line || open === null) continue;
    let close = i + 1;
    while (close < lines.length && !FENCE_CLOSE.test(lines[close]?.body ?? '')) close += 1;
    if (!OPENUI_LANG.test(open[1] ?? '')) {
      i = close;
      continue;
    }
    const unclosed = close >= lines.length;
    if (unclosed && !streaming) break;
    flushMarkdown(line.start);
    const prev = lines[close - 1];
    const nw = prev ? prev.width - prev.body.length : 0;
    const bodyEnd = unclosed ? text.length : (lines[close]?.start ?? text.length) - nw;
    segments.push({
      kind: 'openui',
      text: text.slice(line.start + line.width, bodyEnd),
      blockKey: `s${uiCount++}`,
    });
    if (unclosed) return segments;
    const closeLine = lines[close];
    markdownStart = (closeLine?.start ?? text.length) + (closeLine?.width ?? 0);
    i = close;
  }
  flushMarkdown(text.length);
  return segments;
}

export const hasOpenUiSegment = (text: string) =>
  segmentOpenUi(text).some((seg) => seg.kind === 'openui');
