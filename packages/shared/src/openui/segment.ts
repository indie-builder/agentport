/**
 * 把助手回复切成 Markdown 与 OpenUI 程序两种段。
 *
 * 官方 `stripFences()` 会提取**任意**三反引号围栏，整段交给 Renderer 会把
 * js/json 代码块也当程序解析。这里只认 `openui-lang`（允许 `openui` 别名），
 * 且只识别不在其他围栏内部的围栏。浏览器与服务端共用这一份。
 */

export type OpenUiBlockKey = string;

export interface OpenUiSegment {
  kind: 'markdown' | 'openui';
  text: string;
  blockKey?: OpenUiBlockKey;
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const OPENUI_LANG = /^(?:openui-lang|openui)(?:[ \t]+(.+))?[ \t]*$/;

function isClosingFence(lineBody: string, fenceChar: string, fenceLength: number): boolean {
  const match =
    fenceChar === '`' ? /^ {0,3}(`+)[ \t]*$/.exec(lineBody) : /^ {0,3}(~+)[ \t]*$/.exec(lineBody);
  return match !== null && (match[1]?.length ?? 0) >= fenceLength;
}

interface Line {
  body: string;
  width: number;
  start: number;
}

function splitLines(text: string): Line[] {
  const lines: Line[] = [];
  let start = 0;
  for (const match of text.matchAll(/[^\r\n]*(?:\r\n|\n|\r|$)/g)) {
    const raw = match[0];
    if (raw === '') break;
    lines.push({ body: raw.replace(/\r?\n$|\r$/, ''), width: raw.length, start });
    start += raw.length;
    if (start >= text.length) break;
  }
  return lines;
}

function newlineWidthOf(line: Line | undefined): number {
  if (line === undefined) return 0;
  return line.width - line.body.length;
}

export function segmentOpenUi(text: string, _streaming = false): OpenUiSegment[] {
  const lines = splitLines(text);
  const segments: OpenUiSegment[] = [];
  let markdownStart = 0;
  let uiCount = 0;

  const flushMarkdown = (end: number) => {
    if (end <= markdownStart) return;
    const value = text.slice(markdownStart, end);
    if (value !== '') segments.push({ kind: 'markdown', text: value });
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined) break;
    const open = FENCE_OPEN.exec(line.body);
    if (open === null) continue;

    const fenceChars = open[1] ?? '';
    const fenceChar = fenceChars[0] ?? '`';
    const fenceLength = fenceChars.length;
    const rest = open[2] ?? '';
    if (fenceChar === '`' && rest.includes('```')) continue;

    const langMatch = fenceChar === '`' ? OPENUI_LANG.exec(rest.trimStart()) : null;

    if (langMatch === null) {
      if (fenceChar === '`' && rest.includes('`')) continue;
      let close = index + 1;
      while (
        close < lines.length &&
        !isClosingFence(lines[close]?.body ?? '', fenceChar, fenceLength)
      ) {
        close += 1;
      }
      index = close;
      continue;
    }

    const inlineCode = langMatch[1]?.trim() ?? '';

    let close = index + 1;
    while (
      close < lines.length &&
      !isClosingFence(lines[close]?.body ?? '', fenceChar, fenceLength)
    ) {
      close += 1;
    }
    const unclosed = close >= lines.length;

    flushMarkdown(line.start);
    const bodyStart = line.start + line.width;
    const bodyEnd = unclosed
      ? text.length
      : (lines[close]?.start ?? text.length) - newlineWidthOf(lines[close - 1]);
    const body = bodyEnd > bodyStart ? text.slice(bodyStart, bodyEnd) : '';
    const extracted =
      inlineCode === '' ? body : body === '' ? inlineCode : `${inlineCode}\n${body}`;
    segments.push({
      kind: 'openui',
      text: extracted,
      blockKey: `s${uiCount}`,
    });
    uiCount += 1;
    if (unclosed) return segments;

    const closeLine = lines[close];
    markdownStart = (closeLine?.start ?? text.length) + (closeLine?.width ?? 0);
    index = close;
  }
  flushMarkdown(text.length);
  return segments;
}

export function hasOpenUiSegment(text: string): boolean {
  return segmentOpenUi(text).some((segment) => segment.kind === 'openui');
}
