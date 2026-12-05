import * as Z from '../z.js';
import { OPENUI_PROMPT_OPTIONS } from './meta.js';

export { createOpenUiDefinitions, type OpenUiKit } from './definitions.js';

export const isSafeOpenUrl = (url: string): boolean => {
  const p = Z.parseUrl(url);
  return p !== null && (p.protocol === 'http:' || p.protocol === 'https:');
};
export const openUiActionPartSchema = Z.T(
  'type:l:openui_action,context:uo,formState:ro,formName:so',
);
export const openUiStateEnvelopeSchema = Z.T('version:ln:1,blocks:r');
export const OPENUI_STATE_MAX_BYTES = 64 * 1024;
export const OPENUI_STATE_TOTAL_MAX_BYTES = 256 * 1024;
export interface OpenUiToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
}
export const openUiToolResultSchema = Z.du('status', [
  Z.T('status:l:ok,data:u'),
  Z.T('status:l:error,error'),
  Z.T('status:l:approval_required,approvalId'),
]);
export type OpenUiToolResult = Z.Inf<typeof openUiToolResultSchema>;
export const openUiPromptOptions = (
  input: { tools?: OpenUiToolDescriptor[]; extraRules?: string[] } = {},
) => ({
  inlineMode: true as const,
  editMode: true as const,
  examples: [...OPENUI_PROMPT_OPTIONS.examples],
  additionalRules: [...OPENUI_PROMPT_OPTIONS.additionalRules, ...(input.extraRules ?? [])],
  ...(input.tools?.length ? { tools: input.tools } : {}),
});

interface OpenUiSegment {
  kind: 'markdown' | 'openui';
  text: string;
  blockKey?: string;
}
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const OPENUI_LANG = /^(?:openui-lang|openui)(?:[ \t]+(.+))?[ \t]*$/;
export function segmentOpenUi(text: string, _streaming = false): OpenUiSegment[] {
  const lines: { body: string; width: number; start: number }[] = [];
  for (
    let start = 0, it = text.matchAll(/[^\r\n]*(?:\r\n|\n|\r|$)/g), r = it.next();
    !r.done && r.value[0] && start < text.length;
    r = it.next()
  ) {
    lines.push({ body: r.value[0].replace(/\r?\n$|\r$/, ''), width: r.value[0].length, start });
    start += r.value[0].length;
  }
  const segs: OpenUiSegment[] = [];
  let mdStart = 0,
    uiCount = 0;
  const flush = (end: number) => {
    if (end > mdStart) segs.push({ kind: 'markdown', text: text.slice(mdStart, end) });
  };
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx],
      open = line ? FENCE_OPEN.exec(line.body) : null;
    if (!line || !open) continue;
    const fence = open[1] ?? '',
      ch = fence[0] ?? '`',
      rest = open[2] ?? '';
    if (ch === '`' && rest.includes('```')) continue;
    const lang = ch === '`' ? OPENUI_LANG.exec(rest.trimStart()) : null;
    if (!lang && ch === '`' && rest.includes('`')) continue;
    const closeRe = ch === '`' ? /^ {0,3}(`+)[ \t]*$/ : /^ {0,3}(~+)[ \t]*$/;
    let close = idx + 1;
    while (close < lines.length) {
      const m = closeRe.exec(lines[close]?.body ?? '');
      if (m && (m[1]?.length ?? 0) >= fence.length) break;
      close += 1;
    }
    if (!lang) {
      idx = close;
      continue;
    }
    const inlineCode = lang[1]?.trim() ?? '',
      unclosed = close >= lines.length;
    flush(line.start);
    const bodyStart = line.start + line.width,
      prev = lines[close - 1];
    const bodyEnd = unclosed
      ? text.length
      : (lines[close]?.start ?? text.length) - (prev ? prev.width - prev.body.length : 0);
    const body = bodyEnd > bodyStart ? text.slice(bodyStart, bodyEnd) : '';
    segs.push({
      kind: 'openui',
      text: inlineCode === '' ? body : body === '' ? inlineCode : `${inlineCode}\n${body}`,
      blockKey: `s${uiCount++}`,
    });
    if (unclosed) return segs;
    const cl = lines[close];
    mdStart = (cl?.start ?? text.length) + (cl?.width ?? 0);
    idx = close;
  }
  flush(text.length);
  return segs;
}
export const hasOpenUiSegment = (text: string): boolean =>
  segmentOpenUi(text).some((seg) => seg.kind === 'openui');
