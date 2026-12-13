import * as core from '@agentport/core';
import { isRecord } from '@agentport/core/record';
import { errorText } from '@agentport/shared';
import { fromMarkdown } from 'mdast-util-from-markdown';

import type { OnDemandContainerController } from '../infra/on-demand-containers.js';
import * as K from './connector-kit.js';

const DOCLING_TIMEOUT_MS = 10 * 60 * 1000;
const DATA_URI = /^data:([a-z0-9.+/-]+);base64,([a-z0-9+/=\s]+)$/i;
const MD_DATA_IMG = /!\[[^\]]*\]\(data:[^,)]*,([a-z0-9+/=\s]+)\)/gi;
const MD_PLACEHOLDER_IMG = /<!--\s*image\s*-->/gi;
const EMPTY_INT32 = new Int32Array(0);
const STATUS_ERR = {
  partial_success: ['partial_success', 'Docling 部分成功'],
  skipped: ['unsupported', 'Docling 跳过了该文件'],
  failure: ['upstream_failure', 'Docling 解析失败'],
} as const;

const norm = (v: string) => v.replace(/\s+/g, ' ').trim();
const num = (v: unknown): v is number => typeof v === 'number';
const recArr = (v: unknown) => (Array.isArray(v) ? v : []).filter(isRecord);
const pErr = (code: ConstructorParameters<typeof core.KnowledgeParseError>[0], msg: string) =>
  new core.KnowledgeParseError(code, msg);
const refList = (raw: unknown) =>
  Array.isArray(raw) ? raw.map((c) => (isRecord(c) && typeof c.$ref === 'string' ? c.$ref : '')).filter(Boolean) : [];

type ContainerLease = Pick<OnDemandContainerController, 'withContainer'>;

let doclingLimit = 1;
let doclingActive = 0;
let doclingContainer: ContainerLease | undefined;
const doclingWaiters: Array<() => void> = [];

export function configureDoclingContainer(controller: ContainerLease | undefined): void {
  doclingContainer = controller;
}

function drainDoclingWaiters(): void {
  while (doclingActive < doclingLimit && doclingWaiters.length > 0) {
    const next = doclingWaiters.shift();
    if (!next) break;
    doclingActive += 1;
    next();
  }
}

export function configureDoclingConcurrency(limit: number): void {
  doclingLimit = Math.max(1, Math.floor(limit));
  drainDoclingWaiters();
}

async function acquireDoclingSlot(signal?: AbortSignal): Promise<(() => void) | null> {
  if (signal?.aborted) return null;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    doclingActive = Math.max(0, doclingActive - 1);
    drainDoclingWaiters();
  };
  if (doclingActive < doclingLimit) {
    doclingActive += 1;
    return release;
  }
  const acquired = await new Promise<boolean>((resolve) => {
    const onGrant = () => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    };
    const onAbort = () => {
      const idx = doclingWaiters.indexOf(onGrant);
      if (idx !== -1) doclingWaiters.splice(idx, 1);
      resolve(false);
    };
    doclingWaiters.push(onGrant);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  if (!acquired) return null;
  if (signal?.aborted) {
    release();
    return null;
  }
  return release;
}

function itemLoc(it: Record<string, unknown>) {
  const first = recArr(it.prov)[0];
  const b = K.rec(first?.bbox);
  const pageNo = K.optNum(first?.page_no);
  const selfRef = K.optStr(it.self_ref);
  const co = K.optStr(b?.coord_origin);
  const bbox =
    b && num(b.l) && num(b.t) && num(b.r) && num(b.b)
      ? { l: b.l, t: b.t, r: b.r, b: b.b, ...(co ? { coord_origin: co } : {}) }
      : undefined;
  return { ...(selfRef ? { ref: selfRef } : {}), page: num(pageNo) ? pageNo : 'unknown', ...(bbox ? { bbox } : {}) };
}

function orderedRefs(raw: Record<string, unknown>, includeUnref = true): string[] {
  const groups = recArr(raw.groups).map((g) => refList(g.children));
  const refs: string[] = [];
  const visit = (kids: string[], d = 0) => {
    if (d > 100) return;
    for (const ref of kids) {
      const g = /^#\/groups\/(\d+)$/.exec(ref);
      const grp = g ? groups[Number(g[1])] : undefined;
      if (grp) visit(grp, d + 1);
      else if (!g) refs.push(ref);
    }
  };
  visit(refList(K.rec(raw.body)?.children));
  if (!includeUnref) return refs;
  const seen = new Set(refs);
  for (const [k, len] of [
    ['texts', recArr(raw.texts).length],
    ['tables', recArr(raw.tables).length],
  ] as const)
    for (let i = 0; i < len; i += 1) if (!seen.has(`#/${k}/${i}`)) refs.push(`#/${k}/${i}`);
  return refs;
}

function renderDoclingTable(tbl: Record<string, unknown> | undefined): string {
  const data = K.rec(tbl?.data);
  const cells = recArr(data?.table_cells).flatMap((c) =>
    typeof c.text === 'string' && num(c.start_row_offset_idx) && num(c.start_col_offset_idx)
      ? [{ text: c.text, row: c.start_row_offset_idx, col: c.start_col_offset_idx }]
      : [],
  );
  if (!tbl || !cells.length) return '';
  const rows = K.optNum(data?.num_rows) ?? Math.max(...cells.map((c) => c.row)) + 1;
  const cols = K.optNum(data?.num_cols) ?? Math.max(...cells.map((c) => c.col)) + 1;
  const grid = Array.from({ length: rows }, () => Array.from({ length: cols }, () => ''));
  for (const c of cells) if (grid[c.row]) (grid[c.row] as string[])[c.col] = c.text;
  return K.renderMarkdownTable(grid);
}

function formatTextBlock(it: Record<string, unknown>, lbl: string, val: string): string {
  if (lbl === 'code') {
    const cl = K.optStr(it.code_language);
    return `\`\`\`${cl && cl !== 'unknown' ? cl : ''}\n${val}\n\`\`\``;
  }
  if (lbl === 'list_item') {
    const marker = K.optStr(it.marker)?.trim();
    if (marker && !val.startsWith(marker)) return `${marker} ${val}`;
    if (!/^(?:[-*+]|\d+[.)])\s/.test(val)) return `- ${val}`;
  }
  return val;
}

function doclingBlocks(raw: Record<string, unknown>): core.ParsedBlock[] {
  const texts = recArr(raw.texts);
  const tables = recArr(raw.tables);
  const blocks: core.ParsedBlock[] = [];
  const headings: string[] = [];
  let pending: Array<{ level: number; block: core.ParsedBlock }> = [];
  const flush = (lv: number) => {
    if (!pending.some((e) => e.level >= lv)) return;
    for (const e of pending) blocks.push(e.block);
    pending = [];
  };
  for (const ref of orderedRefs(raw)) {
    const tm = /^#\/texts\/(\d+)$/.exec(ref);
    if (tm) {
      const it = texts[Number(tm[1])];
      const lbl = K.str(it?.label);
      const val = K.str(it?.text).trim();
      if (!it || lbl === 'page_header' || lbl === 'page_footer' || !val) continue;
      if (lbl === 'section_header' || lbl === 'title') {
        const lv = lbl === 'title' ? 1 : Math.max(1, Math.min(6, K.optNum(it.level) ?? 1));
        flush(lv);
        headings.length = Math.min(headings.length, lv - 1);
        headings[lv - 1] = val;
        pending.push({
          level: lv,
          block: { content: val, heading: core.emptyHeading(headings), locator: itemLoc(it) },
        });
        continue;
      }
      pending = [];
      const cl = K.optStr(it.code_language);
      const content = lbl === 'code' ? `\`\`\`${cl && cl !== 'unknown' ? cl : ''}\n${val}\n\`\`\`` : val;
      blocks.push({ content, heading: core.emptyHeading(headings), locator: itemLoc(it) });
      continue;
    }
    const tblm = /^#\/tables\/(\d+)$/.exec(ref);
    const tbl = tblm ? tables[Number(tblm[1])] : undefined;
    const content = renderDoclingTable(tbl);
    if (!tbl || !content) continue;
    pending = [];
    blocks.push({ content, heading: core.emptyHeading(headings), locator: itemLoc(tbl) });
  }
  flush(1);
  return blocks;
}

function renderDoclingJson(
  raw: Record<string, unknown>,
  picByIndex: ReadonlyMap<number, core.ParsedImage>,
): { markdown: string; blocks: core.ParsedBlock[]; pageMap: core.PageRange[] } {
  const texts = recArr(raw.texts);
  const tables = recArr(raw.tables);
  const mdParts: string[] = [];
  const blocks: core.ParsedBlock[] = [];
  const pageMap: core.PageRange[] = [];
  const headings: string[] = [];
  const placedPics = new Set<number>();
  let pending: Array<{ level: number; block: core.ParsedBlock }> = [];
  let curOffset = 0;

  const pushMd = (segment: string) => {
    if (mdParts.length > 0) curOffset += 2;
    const start = curOffset;
    curOffset += segment.length;
    mdParts.push(segment);
    return { start, end: curOffset };
  };

  const emitBlock = (block: core.ParsedBlock) => {
    blocks.push(block);
    const { page, startOffset, endOffset } = block.locator;
    if (num(page) && num(startOffset) && num(endOffset)) pageMap.push({ page, startOffset, endOffset });
  };

  const flush = (lv: number) => {
    if (!pending.some((e) => e.level >= lv)) return;
    for (const e of pending) emitBlock(e.block);
    pending = [];
  };

  for (const ref of orderedRefs(raw)) {
    const tm = /^#\/texts\/(\d+)$/.exec(ref);
    if (tm) {
      const it = texts[Number(tm[1])];
      const lbl = K.str(it?.label);
      const val = K.str(it?.text).trim();
      if (!it || lbl === 'page_header' || lbl === 'page_footer' || !val) continue;
      if (lbl === 'section_header' || lbl === 'title') {
        const lv = lbl === 'title' ? 1 : Math.max(1, Math.min(6, K.optNum(it.level) ?? 1));
        flush(lv);
        headings.length = Math.min(headings.length, lv - 1);
        headings[lv - 1] = val;
        const prefix = `${'#'.repeat(lv)} `;
        const span = pushMd(`${prefix}${val}`);
        pending.push({
          level: lv,
          block: {
            content: val,
            heading: core.emptyHeading(headings),
            locator: { ...itemLoc(it), startOffset: span.start + prefix.length, endOffset: span.end },
          },
        });
        continue;
      }
      pending = [];
      const content = formatTextBlock(it, lbl, val);
      const span = pushMd(content);
      emitBlock({
        content,
        heading: core.emptyHeading(headings),
        locator: { ...itemLoc(it), startOffset: span.start, endOffset: span.end },
        ...(lbl === 'code' ? { kind: 'code' as const } : {}),
      });
      continue;
    }
    const tblm = /^#\/tables\/(\d+)$/.exec(ref);
    if (tblm) {
      const tbl = tables[Number(tblm[1])];
      const content = renderDoclingTable(tbl);
      if (!tbl || !content) continue;
      pending = [];
      const span = pushMd(content);
      emitBlock({
        content,
        heading: core.emptyHeading(headings),
        locator: { ...itemLoc(tbl), startOffset: span.start, endOffset: span.end },
        kind: 'table',
      });
      continue;
    }
    const pm = /^#\/pictures\/(\d+)$/.exec(ref);
    if (pm) {
      const idx = Number(pm[1]);
      const pic = picByIndex.get(idx);
      if (pic && !placedPics.has(idx)) {
        placedPics.add(idx);
        pushMd(`![${pic.name}](images/${pic.name})`);
      }
    }
  }
  flush(1);
  for (const [idx, pic] of picByIndex) {
    if (!placedPics.has(idx)) pushMd(`![${pic.name}](images/${pic.name})`);
  }

  const markdown = mdParts.join('\n\n');
  const lineStarts = core.splitLines(markdown).offsets;
  const located = blocks.map((b) => {
    const startOffset = num(b.locator.startOffset) ? b.locator.startOffset : 0;
    return { ...b, locator: { ...b.locator, line: core.lineAtOffset(lineStarts, startOffset) } };
  });
  return { markdown, blocks: located, pageMap };
}

type Range = { start: number; end: number };

export interface DisplaySource {
  text: string;
  starts: Int32Array;
  ends: Int32Array;
}

function decodeUtf16Slice(codes: Uint16Array, start: number, end: number): string {
  const len = end - start;
  if (len <= 0) return '';
  const CHUNK = 16_384;
  if (len <= CHUNK) return String.fromCharCode(...codes.subarray(start, end));
  const parts: string[] = [];
  for (let i = start; i < end; i += CHUNK) {
    parts.push(String.fromCharCode(...codes.subarray(i, Math.min(i + CHUNK, end))));
  }
  return parts.join('');
}

export function markdownDisplaySource(content: string, srcStart = 0): DisplaySource {
  const tree = fromMarkdown(content);
  let cap = Math.max(16, content.length);
  let chars = new Uint16Array(cap);
  let starts = new Int32Array(cap);
  let ends = new Int32Array(cap);
  let len = 0;
  let lastWasSpace = false;

  const ensureCap = (needed: number) => {
    if (needed <= cap) return;
    while (cap < needed) cap *= 2;
    const nextChars = new Uint16Array(cap);
    const nextStarts = new Int32Array(cap);
    const nextEnds = new Int32Array(cap);
    nextChars.set(chars.subarray(0, len));
    nextStarts.set(starts.subarray(0, len));
    nextEnds.set(ends.subarray(0, len));
    chars = nextChars;
    starts = nextStarts;
    ends = nextEnds;
  };

  const appendChar = (rawCh: string, sOff: number, eOff: number) => {
    if (!rawCh) return;
    const isSpace = /\s/.test(rawCh);
    if (isSpace && lastWasSpace) {
      if (len > 0) ends[len - 1] = eOff;
      return;
    }
    ensureCap(len + 1);
    chars[len] = isSpace ? 0x20 : rawCh.charCodeAt(0);
    starts[len] = sOff;
    ends[len] = eOff;
    len += 1;
    lastWasSpace = isSpace;
  };

  const appendNull = (val: string) => {
    for (let i = 0; i < val.length; i += 1) appendChar(val[i] ?? '', -1, -1);
  };

  const visit = (node: (typeof tree.children)[number]) => {
    if (node.type === 'image' || node.type === 'imageReference') return;
    const [s, e, before] = [node.position?.start.offset, node.position?.end.offset, len];
    if ('children' in node) for (const c of node.children) visit(c);
    else if ('value' in node) {
      const val = node.value.replace(/\r\n?/g, '\n');
      if (node.type === 'inlineCode') {
        appendNull(val);
      } else {
        let at = s ?? 0;
        for (let i = 0; i < val.length;) {
          const from = at;
          let dec = content[at] ?? '';
          if (content[at] === '\r') {
            dec = '\n';
            at += content[at + 1] === '\n' ? 2 : 1;
          } else if (content[at] === '\\' && /[!-/:-@[-`{-~]/.test(content[at + 1] ?? '')) {
            dec = content[at + 1] ?? '';
            at += 2;
          } else {
            const ent = content[at] === '&' ? /^&(?:#\d+|#x[\da-f]+|[a-z]+);/i.exec(content.slice(at)) : null;
            const p = ent ? fromMarkdown(ent[0]).children[0] : undefined;
            const t = p?.type === 'paragraph' ? p.children[0] : undefined;
            if (ent && t?.type === 'text') [dec, at] = [t.value, at + ent[0].length];
            else at += 1;
          }
          if (s === undefined || e === undefined || at > e || !val.startsWith(dec, i) || !dec) {
            for (let r = i; r < val.length; r += 1) appendChar(val[r] ?? '', -1, -1);
            break;
          }
          for (let p = 0; p < dec.length; p += 1) {
            appendChar(val[i + p] ?? '', p === 0 ? srcStart + from : -1, p === dec.length - 1 ? srcStart + at : -1);
          }
          i += dec.length;
        }
      }
    } else if (node.type === 'break') {
      appendChar('\n', s === undefined ? -1 : srcStart + s, e === undefined ? -1 : srcStart + e);
    }
    if (len > before && s !== undefined && e !== undefined) {
      starts[before] = srcStart + s;
      ends[len - 1] = srcStart + e;
    }
  };
  for (const [i, n] of tree.children.entries()) {
    if (i > 0) appendNull('\n');
    visit(n);
  }
  let lead = 0;
  while (lead < len && chars[lead] === 0x20) lead += 1;
  let trail = len;
  while (trail > lead && chars[trail - 1] === 0x20) trail -= 1;
  return {
    text: decodeUtf16Slice(chars, lead, trail),
    starts: starts.slice(lead, trail),
    ends: ends.slice(lead, trail),
  };
}

const PLAIN_CELL_RE = /^[^*`[\]\\&<~\r\n]+$/;
const EMPH_UNDERSCORE_RE = /(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/;
const CELL_BLOCK_PREFIX_RE = /^\s*(?:#|>|[-+](?:\s|$)|\d+[.)](?:\s|$)|-{3,})/;
const cellDisplayText = (c: string) => {
  const trimmed = c.trim();
  if (!trimmed) return '';
  return PLAIN_CELL_RE.test(trimmed) && !EMPH_UNDERSCORE_RE.test(trimmed) && !CELL_BLOCK_PREFIX_RE.test(trimmed)
    ? norm(trimmed)
    : norm(markdownDisplaySource(c).text);
};

function fingerprint(content: string, knownKind?: 'table' | 'code' | 'text'): string {
  const isTable = knownKind !== undefined ? knownKind === 'table' : core.isTableBlock(content);
  if (isTable) {
    const rows = content
      .split('\n')
      .filter((l) => !core.isTableDelimiterLine(l))
      .map((l) =>
        l
          .trim()
          .replace(/^\||(?<!\\)\|$/g, '')
          .split(/(?<!\\)\|/)
          .map(cellDisplayText),
      );
    return JSON.stringify(rows);
  }
  const lines = content.split('\n');
  const op = core.fenceStartMarker(lines[0] ?? '');
  return op && lines.length > 1 && core.fenceCloser(op).test(lines.at(-1) ?? '')
    ? norm(lines.slice(1, -1).join(' '))
    : norm(content);
}

function lowerBound(arr: readonly number[], target: number): number {
  let [lo, hi] = [0, arr.length];
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((arr[mid] ?? 0) < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function anchorParsedBlocks(blocks: core.ParsedBlock[], md: string, order: string[]) {
  const isWord = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}_]/u.test(c);
  const bKind = (b: core.ParsedBlock) => {
    const k = b.kind ?? (core.isTableBlock(b.content) ? 'table' : core.isFenceStart(b.content) ? 'code' : 'text');
    return k === 'text' && /^!\[[^\]]*\]\([^)]*\)$/.test(b.content) ? 'image' : k;
  };
  const regions = core
    .markdownBlocks(md, (_l, start = 0, end = start) => ({ start, end }))
    .map((b) => {
      const { start, end } = b.locator as Range;
      const kind = bKind(b);
      const display: DisplaySource =
        kind === 'text'
          ? markdownDisplaySource(md.slice(start, end), start)
          : { text: '', starts: EMPTY_INT32, ends: EMPTY_INT32 };
      return {
        content: b.content,
        heading: b.heading,
        kind,
        start,
        end,
        display,
        claims: [] as Array<Range & { locator: core.ParsedBlock['locator'] }>,
      };
    });
  const textRegions: typeof regions = [];
  const regionsByFp = new Map<string, typeof regions>();
  const fpCursor = new Map<string, number>();
  for (const r of regions) {
    if (r.kind === 'text') textRegions.push(r);
    else if (r.kind === 'table' || r.kind === 'code') {
      const key = `${r.kind}\0${fingerprint(r.content, r.kind)}`;
      const list = regionsByFp.get(key);
      if (list) list.push(r);
      else regionsByFp.set(key, [r]);
    }
  }
  const lineStarts = core.splitLines(md).offsets;
  const unlocated: core.ParsedBlock[] = [];
  const matches = new Map<string, Range>();

  for (const b of blocks) {
    const kind = b.kind ?? (core.isTableBlock(b.content) ? 'table' : core.isFenceStart(b.content) ? 'code' : 'text');
    if (kind === 'table' || kind === 'code') {
      const key = `${kind}\0${fingerprint(b.content, kind)}`;
      const list = regionsByFp.get(key);
      const cur = fpCursor.get(key) ?? 0;
      const r = list?.[cur];
      if (r) {
        fpCursor.set(key, cur + 1);
        const range = { start: r.start, end: r.end };
        r.claims.push({ ...range, locator: b.locator });
        if (typeof b.locator.ref === 'string') matches.set(b.locator.ref, range);
      } else unlocated.push(b);
      continue;
    }
    const needle = norm(b.content);
    let hit = false;
    for (const r of textRegions) {
      let range: Range | null = null;
      const { text, starts, ends } = r.display;
      for (let at = needle ? text.indexOf(needle) : -1; at !== -1; at = text.indexOf(needle, at + 1)) {
        const end = at + needle.length;
        const [fStart, lEnd] = [starts[at] ?? -1, ends[end - 1] ?? -1];
        if (fStart < 0 || lEnd < 0) continue;
        if ((isWord(needle[0]) && isWord(text[at - 1])) || (isWord(needle.at(-1)) && isWord(text[end]))) continue;
        const cand = { start: fStart, end: lEnd };
        if (!r.claims.some((c) => cand.start < c.end && c.start < cand.end)) {
          range = cand;
          break;
        }
      }
      if (!range) continue;
      r.claims.push({ ...range, locator: b.locator });
      if (typeof b.locator.ref === 'string') matches.set(b.locator.ref, range);
      hit = true;
      break;
    }
    if (!hit) unlocated.push(b);
  }

  const anchored: core.ParsedBlock[] = [];
  const pageMap: core.PageRange[] = [];
  const emit = (
    r: (typeof regions)[number],
    s: number,
    e: number,
    meta: core.ParsedBlock['locator'] = { page: 'unknown' },
  ) => {
    const raw = md.slice(s, e);
    const [from, to] = [s + raw.length - raw.trimStart().length, s + raw.trimEnd().length];
    if (from >= to) return;
    const locator = { ...meta, startOffset: from, endOffset: to, line: core.lineAtOffset(lineStarts, from) };
    anchored.push({ content: md.slice(from, to).replace(/\r\n?/g, '\n'), heading: r.heading, locator });
    if (num(meta.page)) pageMap.push({ page: meta.page, startOffset: from, endOffset: to });
  };
  for (const r of regions) {
    let cur = r.start;
    for (const c of r.claims.sort((a, b) => a.start - b.start)) {
      if (cur < c.start) emit(r, cur, c.start);
      emit(r, c.start, c.end, c.locator);
      cur = c.end;
    }
    if (cur < r.end) emit(r, cur, r.end);
  }

  const between = new Map<string, core.ParsedBlock[]>();
  const trailing: core.ParsedBlock[] = [];
  if (unlocated.length) {
    const orderIdx = new Map<string, number>();
    const matchedIdx: number[] = [];
    for (let i = 0; i < order.length; i += 1) {
      const ref = order[i];
      if (ref === undefined) continue;
      if (!orderIdx.has(ref)) orderIdx.set(ref, i);
      if (matches.has(ref)) matchedIdx.push(i);
    }
    for (const b of unlocated) {
      const idx = typeof b.locator.ref === 'string' ? (orderIdx.get(b.locator.ref) ?? -1) : -1;
      if (idx < 0) {
        trailing.push(b);
        continue;
      }
      const pos = lowerBound(matchedIdx, idx);
      const before = pos > 0 ? order[matchedIdx[pos - 1] ?? -1] : undefined;
      const afterPos = matchedIdx[pos] === idx ? pos + 1 : pos;
      const after = afterPos < matchedIdx.length ? order[matchedIdx[afterPos] ?? -1] : undefined;
      const [l, r] = [before ? matches.get(before) : undefined, after ? matches.get(after) : undefined];
      if (after && l && r && l.end <= r.start) {
        const list = between.get(after) ?? [];
        list.push(b);
        between.set(after, list);
      } else trailing.push(b);
    }
  }
  const placed = anchored.flatMap((b) => [
    ...(typeof b.locator.ref === 'string' ? (between.get(b.locator.ref) ?? []) : []),
    b,
  ]);
  return { blocks: [...placed, ...trailing], pageMap };
}

function rewriteMarkdownImages(
  rawMd: string,
  json: Record<string, unknown>,
  picByIndex: ReadonlyMap<number, core.ParsedImage>,
  images: readonly core.ParsedImage[],
): string {
  let bySha: Map<string, string> | null = null;
  const getBySha = () => {
    if (!bySha) bySha = new Map(images.map((image) => [core.sha256Hex(image.data), image.name]));
    return bySha;
  };
  let md = rawMd.replace(MD_DATA_IMG, (_, p: string) => {
    const name = getBySha().get(core.sha256Hex(Buffer.from(p, 'base64')));
    return name ? `![${name}](images/${name})` : '<!-- image -->';
  });
  if (picByIndex.size > 0 && md.includes('<!--')) {
    const orderedPicIndices = orderedRefs(json, false).flatMap((ref) => {
      const m = /^#\/pictures\/(\d+)$/.exec(ref);
      return m?.[1] ? [Number(m[1])] : [];
    });
    let cursor = 0;
    md = md.replace(MD_PLACEHOLDER_IMG, () => {
      const pic = orderedPicIndices.length > 0 ? picByIndex.get(orderedPicIndices[cursor++] ?? -1) : images[cursor++];
      return pic ? `![${pic.name}](images/${pic.name})` : '<!-- image -->';
    });
  }
  return md;
}

export async function parseWithDocling({
  bytes,
  filename,
  mimeType,
  parserUrl,
  parserKey,
  signal,
}: {
  bytes: Uint8Array;
  filename: string;
  mimeType: string;
  parserUrl: string;
  parserKey?: string;
  signal?: AbortSignal;
}): Promise<core.ParsedDocument> {
  const release = await acquireDoclingSlot(signal);
  if (!release) throw pErr('aborted', 'Docling 解析已取消');
  try {
    const endpoint = `${K.trimSlash(parserUrl)}/v1/convert/file`;
    const form = new FormData();
    form.append('files', new Blob([bytes], { type: mimeType }), filename);
    // 仅请求 json 格式，避免 md + json 双份 embedded base64 图片同时驻留内存
    const fields =
      'to_formats=json,do_ocr=true,do_table_structure=true,target_type=inbody,image_export_mode=embedded,include_images=true';
    for (const p of fields.split(',')) form.append(...(p.split('=') as [string, string]));
    const timeout = AbortSignal.timeout(DOCLING_TIMEOUT_MS);
    const reqSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const fetchRaw = async (): Promise<unknown> => {
      let res: Response;
      try {
        res = await fetch(endpoint, {
          method: 'POST',
          body: form,
          redirect: 'manual',
          signal: reqSignal,
          ...(parserKey ? { headers: { 'X-Api-Key': parserKey } } : {}),
        });
      } catch (err) {
        if (signal?.aborted) throw pErr('aborted', 'Docling 解析已取消');
        if (timeout.aborted) throw pErr('upstream_http', `Docling 超过 ${DOCLING_TIMEOUT_MS}ms 未响应`);
        throw pErr('upstream_http', `请求 Docling 失败: ${errorText(err)}`);
      }
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        await res.body?.cancel();
        throw pErr('redirect', `Docling 返回重定向 ${res.status}，需要把 ${endpoint} 指向最终地址`);
      }
      if (!res.ok) throw pErr('upstream_http', `Docling 返回 HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
      try {
        return await res.json();
      } catch {
        throw pErr('invalid_response', 'Docling 返回的不是合法 JSON');
      }
    };
    let raw: unknown;
    try {
      raw = doclingContainer ? await doclingContainer.withContainer(fetchRaw, reqSignal) : await fetchRaw();
    } catch (err) {
      if (err instanceof core.KnowledgeParseError) throw err;
      if (signal?.aborted) throw pErr('aborted', 'Docling 解析已取消');
      if (timeout.aborted) throw pErr('upstream_http', `Docling 超过 ${DOCLING_TIMEOUT_MS}ms 未响应`);
      throw pErr('upstream_http', `启动或请求 Docling 失败: ${errorText(err)}`);
    }
    if (!isRecord(raw) || typeof raw.status !== 'string')
      throw pErr('invalid_response', 'Docling 响应不符合约定: 缺少 status');
    const detail = recArr(raw.errors)
      .map((e) => K.str(e.error_message))
      .filter(Boolean)
      .join('; ');
    if (raw.status in STATUS_ERR) {
      const [code, msg] = STATUS_ERR[raw.status as keyof typeof STATUS_ERR];
      throw pErr(code, `${msg}${detail ? `: ${detail}` : ''}`);
    }
    if (raw.status !== 'success') throw pErr('invalid_response', `Docling 响应状态未知: ${raw.status}`);

    const doc = K.rec(raw.document);
    if (!doc?.json_content) throw pErr('invalid_response', 'Docling 成功响应缺少 document.json_content');
    if (!isRecord(doc.json_content)) throw pErr('invalid_response', 'Docling json_content 无效');
    const json = doc.json_content;
    const images: core.ParsedImage[] = [];
    const picByIndex = new Map<number, core.ParsedImage>();
    for (const [i, pic] of recArr(json.pictures).entries()) {
      const img = K.rec(pic.image);
      const m = DATA_URI.exec(K.str(img?.uri));
      const page = K.optNum(recArr(pic.prov)[0]?.page_no);
      if (!m || !num(page)) continue;
      const payload = m[2] ?? '';
      const imgBytes = Buffer.from(payload, 'base64');
      if (!imgBytes.length) continue;
      const imgMime = m[1] ?? K.optStr(img?.mimetype) ?? 'application/octet-stream';
      const ext = imgMime.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'bin';
      const parsedImg: core.ParsedImage = { name: `image-${i + 1}.${ext}`, data: imgBytes, mimeType: imgMime, page };
      images.push(parsedImg);
      picByIndex.set(i, parsedImg);
    }

    const rawMd = K.optStr(doc.md_content);
    if (!rawMd) {
      const rendered = renderDoclingJson(json, picByIndex);
      if (!rendered.blocks.length && !rendered.markdown.trim())
        throw pErr('invalid_response', 'Docling 响应没有任何可索引内容');
      return { ...rendered, images };
    }
    const markdown = rewriteMarkdownImages(rawMd, json, picByIndex, images);
    const blocks = doclingBlocks(json);
    if (!blocks.length && !markdown.trim()) throw pErr('invalid_response', 'Docling 响应没有任何可索引内容');
    return { markdown, images, ...anchorParsedBlocks(blocks, markdown, orderedRefs(json, false)) };
  } finally {
    release();
  }
}
