import { isSafeOpenUrl } from '@agentport/shared';
import type { CardSource } from '../shared.js';

const CITATION_RE = /(?<![[\\\]])\[(\d+)\](?![([:\]])/g;

function replaceCitationsInProse(segment: string, sources: readonly CardSource[]): string {
  return segment.replace(CITATION_RE, (match, digits: string) => {
    const index = Number(digits) - 1;
    if (!Number.isInteger(index) || index < 0 || index >= sources.length) return match;
    const source = sources[index];
    if (!source) return match;
    if (source.url && isSafeOpenUrl(source.url)) {
      const href = new URL(source.url).href
        .replaceAll('(', '%28')
        .replaceAll(')', '%29')
        .replaceAll('"', '%22');
      const title = (source.title || source.sourceName)
        .replaceAll('\\', '\\\\')
        .replaceAll('"', '\\"')
        .replace(/\s+/g, ' ')
        .trim();
      return title ? `[\\[${digits}\\]](${href} "${title}")` : `[\\[${digits}\\]](${href})`;
    }
    return `[${digits}]`;
  });
}

export function formatTextWithCitations(text: string, sources: readonly CardSource[]): string {
  if (sources.length === 0 || !text.includes('[')) return text;
  let result = '';
  let prose = '';
  let index = 0;

  const flush = () => {
    if (prose !== '') {
      result += replaceCitationsInProse(prose, sources);
      prose = '';
    }
  };

  while (index < text.length) {
    const atLineStart = index === 0 || text[index - 1] === '\n';
    if (atLineStart) {
      const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(text.slice(index));
      if (fenceMatch) {
        flush();
        const fence = fenceMatch[1] ?? '```';
        const marker = fence[0] ?? '`';
        const firstNewline = text.indexOf('\n', index);
        if (firstNewline === -1) {
          result += text.slice(index);
          break;
        }
        let cursor = firstNewline + 1;
        let end = text.length;
        const closeRe = new RegExp(`^ {0,3}${marker}{${fence.length},}[ \\t]*$`);
        while (cursor < text.length) {
          const nextNewline = text.indexOf('\n', cursor);
          const lineEnd = nextNewline === -1 ? text.length : nextNewline;
          if (closeRe.test(text.slice(cursor, lineEnd).replace(/\r$/, ''))) {
            end = nextNewline === -1 ? text.length : nextNewline + 1;
            break;
          }
          if (nextNewline === -1) break;
          cursor = nextNewline + 1;
        }
        result += text.slice(index, end);
        index = end;
        continue;
      }
    }

    if (text[index] === '`') {
      let tickEnd = index;
      while (tickEnd < text.length && text[tickEnd] === '`') tickEnd += 1;
      const tickLen = tickEnd - index;
      let search = tickEnd;
      let closePos = -1;
      while (search < text.length) {
        const found = text.indexOf('`', search);
        if (found === -1) break;
        let runEnd = found;
        while (runEnd < text.length && text[runEnd] === '`') runEnd += 1;
        if (runEnd - found === tickLen) {
          closePos = runEnd;
          break;
        }
        search = runEnd;
      }
      if (closePos !== -1) {
        flush();
        result += text.slice(index, closePos);
        index = closePos;
        continue;
      }
      prose += text.slice(index, tickEnd);
      index = tickEnd;
      continue;
    }

    prose += text[index];
    index += 1;
  }

  flush();
  return result;
}
