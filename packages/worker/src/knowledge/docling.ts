import * as core from '@agentport/core';
import { isRecord } from '@agentport/core/record';
import { errorText } from '@agentport/shared';
import { fromMarkdown } from 'mdast-util-from-markdown';

import * as K from './connector-kit.js';

const DOCLING_TIMEOUT_MS = 10 * 60 * 1000;
const DATA_URI = /^data:([a-z0-9.+/-]+);base64,([a-z0-9+/=\s]+)$/i;
const MD_DATA_IMG = /!\[[^\]]*\]\(data:[^,)]*,([a-z0-9+/=\s]+)\)/gi;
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
    const data = K.rec(tbl?.data);
    const cells = recArr(data?.table_cells).flatMap((c) =>
      typeof c.text === 'string' && num(c.start_row_offset_idx) && num(c.start_col_offset_idx)
        ? [{ text: c.text, row: c.start_row_offset_idx, col: c.start_col_offset_idx }]
        : [],
    );
    if (!tbl || !cells.length) continue;
    const rows = K.optNum(data?.num_rows) ?? Math.max(...cells.map((c) => c.row)) + 1;
    const cols = K.optNum(data?.num_cols) ?? Math.max(...cells.map((c) => c.col)) + 1;
    const grid = Array.from({ length: rows }, () => Array.from({ length: cols }, () => ''));
    for (const c of cells) if (grid[c.row]) (grid[c.row] as string[])[c.col] = c.text;
    const content = K.renderMarkdownTable(grid);
    if (!content) continue;
    pending = [];
    blocks.push({ content, heading: core.emptyHeading(headings), locator: itemLoc(tbl) });
  }
  flush(1);
  return blocks;
}

type Range = { start: number; end: number };
type DispRange = { start: number | null; end: number | null };

function markdownDisplaySource(content: string, srcStart = 0) {
  const tree = fromMarkdown(content);
  let text = '';
  const ranges: DispRange[] = [];
  const append = (val: string, rs: DispRange[]) => {
    for (let i = 0; i < val.length; i += 1) {
      const ch = /\s/.test(val[i] ?? '') ? ' ' : (val[i] ?? '');
      const r = rs[i] ?? { start: null, end: null };
      if (ch === ' ' && text.endsWith(' ')) {
        const prev = ranges.at(-1);
        if (prev) prev.end = r.end;
        continue;
      }
      text += ch;
      ranges.push(r);
    }
  };
  const visit = (node: (typeof tree.children)[number]) => {
    if (node.type === 'image' || node.type === 'imageReference') return;
    const [s, e, before] = [node.position?.start.offset, node.position?.end.offset, text.length];
    if ('children' in node) for (const c of node.children) visit(c);
    else if ('value' in node) {
      const val = node.value.replace(/\r\n?/g, '\n');
      let at = s ?? 0;
      const rs: DispRange[] = [];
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
          for (let r = i; r < val.length; r += 1) rs.push({ start: null, end: null });
          break;
        }
        for (let p = 0; p < dec.length; p += 1)
          rs.push({ start: p === 0 ? srcStart + from : null, end: p === dec.length - 1 ? srcStart + at : null });
        i += dec.length;
      }
      append(val, node.type === 'inlineCode' ? [] : rs);
    } else if (node.type === 'break')
      append('\n', [{ start: s === undefined ? null : srcStart + s, end: e === undefined ? null : srcStart + e }]);
    if (text.length > before && s !== undefined && e !== undefined) {
      if (ranges[before]) ranges[before].start = srcStart + s;
      const last = ranges.at(-1);
      if (last) last.end = srcStart + e;
    }
  };
  for (const [i, n] of tree.children.entries()) {
    if (i > 0) append('\n', []);
    visit(n);
  }
  const [lead, trail] = [text.length - text.trimStart().length, text.trimEnd().length];
  return { text: text.slice(lead, trail), ranges: ranges.slice(lead, trail) };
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
      const display = kind === 'text' ? markdownDisplaySource(md.slice(start, end), start) : { text: '', ranges: [] };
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
      const { text, ranges } = r.display;
      for (let at = needle ? text.indexOf(needle) : -1; at !== -1; at = text.indexOf(needle, at + 1)) {
        const end = at + needle.length;
        const [f, l] = [ranges[at], ranges[end - 1]];
        if (f?.start == null || l?.end == null) continue;
        if ((isWord(needle[0]) && isWord(text[at - 1])) || (isWord(needle.at(-1)) && isWord(text[end]))) continue;
        const cand = { start: f.start, end: l.end };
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
  const endpoint = `${K.trimSlash(parserUrl)}/v1/convert/file`;
  const form = new FormData();
  form.append('files', new Blob([bytes], { type: mimeType }), filename);
  const fields =
    'to_formats=md,to_formats=json,do_ocr=true,do_table_structure=true,target_type=inbody,image_export_mode=embedded,include_images=true';
  for (const p of fields.split(',')) form.append(...(p.split('=') as [string, string]));
  const timeout = AbortSignal.timeout(DOCLING_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      body: form,
      redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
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
  let raw: unknown;
  try {
    raw = JSON.parse(await res.text());
  } catch {
    throw pErr('invalid_response', 'Docling 返回的不是合法 JSON');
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
  const embedded: Array<{ image: core.ParsedImage; payload: string }> = [];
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
    embedded.push({
      image: { name: `image-${i + 1}.${ext}`, data: imgBytes, mimeType: imgMime, page },
      payload: payload.replace(/\s+/g, ''),
    });
  }
  const byPayload = new Map(embedded.map(({ image, payload }) => [payload, image.name]));
  const markdown = (K.optStr(doc.md_content) ?? '').replace(MD_DATA_IMG, (_, p: string) => {
    const name = byPayload.get(p.replace(/\s+/g, ''));
    return name ? `![${name}](images/${name})` : '<!-- image -->';
  });
  const blocks = doclingBlocks(json);
  if (!blocks.length && !markdown.trim()) throw pErr('invalid_response', 'Docling 响应没有任何可索引内容');
  const images = embedded.map((e) => e.image);
  if (!markdown) {
    const finalMd = blocks.map((b) => b.content).join('\n\n');
    const lineStarts = core.splitLines(finalMd).offsets;
    const pageMap: core.PageRange[] = [];
    let cur = 0;
    const located = blocks.map((b) => {
      const [s, e] = [cur, cur + b.content.length];
      cur = e + 2;
      if (num(b.locator.page)) pageMap.push({ page: b.locator.page, startOffset: s, endOffset: e });
      return { ...b, locator: { ...b.locator, startOffset: s, endOffset: e, line: core.lineAtOffset(lineStarts, s) } };
    });
    return { markdown: finalMd, blocks: located, images, pageMap };
  }
  return { markdown, images, ...anchorParsedBlocks(blocks, markdown, orderedRefs(json, false)) };
}
