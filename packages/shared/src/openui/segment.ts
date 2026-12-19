import * as Z from '../z.js';

export const isSafeOpenUrl = (url: string): boolean => {
  const p = Z.parseUrl(url);
  return p !== null && (p.protocol === 'http:' || p.protocol === 'https:');
};
export const openUiActionPartSchema = Z.T('type:l:openui_action,params:ro,context:uo,formState:ro,formName:so');
export type OpenUiActionPart = Z.Inf<typeof openUiActionPartSchema>;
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
export interface OpenUiSegment {
  kind: 'markdown' | 'openui';
  text: string;
  blockKey?: string;
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const OPENUI_LANG = /^(?:openui-lang|openui)[ \t]*$/;

function scanOpenUiQuote(line: string, quote: '"' | "'" | null): '"' | "'" | null {
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (quote !== null) {
      if (c === '\\') i += 1;
      else if (c === quote) quote = null;
    } else if (c === '#' || (c === '/' && line[i + 1] === '/')) break;
    else if (c === '"' || c === "'") quote = c;
  }
  return quote;
}

export function segmentOpenUi(text: string): OpenUiSegment[] {
  const lines = Array.from(text.matchAll(/[^\r\n]*(?:\r\n|\n|\r|$)/g))
    .filter((m) => m[0].length > 0)
    .map((m) => ({ body: m[0].replace(/\r?\n$|\r$/, ''), width: m[0].length, start: m.index }));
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
    if (ch === '`' && rest.includes('`')) continue;
    const isOpenUi = ch === '`' && OPENUI_LANG.test(rest.trimStart());
    const closeRe = ch === '`' ? /^ {0,3}(`+)[ \t]*$/ : /^ {0,3}(~+)[ \t]*$/;
    let close = idx + 1,
      quote: '"' | "'" | null = null;
    for (; close < lines.length; close += 1) {
      const bodyLine = lines[close]?.body ?? '';
      if (quote === null && (closeRe.exec(bodyLine)?.[1]?.length ?? 0) >= fence.length) break;
      if (isOpenUi) quote = scanOpenUiQuote(bodyLine, quote);
    }
    if (!isOpenUi) {
      idx = close;
      continue;
    }
    flush(line.start);
    const bodyStart = line.start + line.width,
      prev = lines[close - 1];
    const bodyEnd =
      close >= lines.length
        ? text.length
        : (lines[close]?.start ?? text.length) - (prev ? prev.width - prev.body.length : 0);
    segs.push({
      kind: 'openui',
      text: bodyEnd > bodyStart ? text.slice(bodyStart, bodyEnd) : '',
      blockKey: `s${uiCount++}`,
    });
    if (close >= lines.length) return segs;
    const cl = lines[close];
    mdStart = (cl?.start ?? text.length) + (cl?.width ?? 0);
    idx = close;
  }
  flush(text.length);
  return segs;
}
export const hasOpenUiSegment = (text: string): boolean => segmentOpenUi(text).some((seg) => seg.kind === 'openui');
