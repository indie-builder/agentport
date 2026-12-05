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
  Array.isArray(raw)
    ? raw.map((c) => (isRecord(c) && typeof c.$ref === 'string' ? c.$ref : '')).filter(Boolean)
    : [];

function itemLoc(it: Record<string, unknown>) {
  const first = recArr(it.prov)[0];
  const b = isRecord(first?.bbox) ? first.bbox : undefined;
  const co = K.optStr(b?.coord_origin);
  const bbox =
    b && num(b.l) && num(b.t) && num(b.r) && num(b.b)
      ? { l: b.l, t: b.t, r: b.r, b: b.b, ...(co ? { coord_origin: co } : {}) }
      : undefined;
  const pageNo = K.optNum(first?.page_no);
  const selfRef = K.optStr(it.self_ref);
  return {
    ...(selfRef ? { ref: selfRef } : {}),
    page: num(pageNo) ? pageNo : 'unknown',
    ...(bbox ? { bbox } : {}),
  };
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
  visit(isRecord(raw.body) ? refList(raw.body.children) : []);
  if (!includeUnref) return refs;
  const seen = new Set(refs);
  const [tl, tbl] = [recArr(raw.texts).length, recArr(raw.tables).length];
  for (let i = 0; i < tl; i += 1) if (!seen.has(`#/texts/${i}`)) refs.push(`#/texts/${i}`);
  for (let i = 0; i < tbl; i += 1) if (!seen.has(`#/tables/${i}`)) refs.push(`#/tables/${i}`);
  return refs;
}

function doclingBlocks(raw: Record<string, unknown>): core.ParsedBlock[] {
  const [texts, tables] = [recArr(raw.texts), recArr(raw.tables)];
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
      const [lbl, val] = [K.str(it?.label), K.str(it?.text).trim()];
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
      const lang = cl && cl !== 'unknown' ? cl : '';
      const content = lbl === 'code' ? `\`\`\`${lang}\n${val}\n\`\`\`` : val;
      blocks.push({ content, heading: core.emptyHeading(headings), locator: itemLoc(it) });
      continue;
    }
    const tblm = /^#\/tables\/(\d+)$/.exec(ref);
    const tbl = tblm ? tables[Number(tblm[1])] : undefined;
    const data = isRecord(tbl?.data) ? tbl.data : undefined;
    const cells = recArr(data?.table_cells).flatMap((c) =>
      typeof c.text === 'string' && num(c.start_row_offset_idx) && num(c.start_col_offset_idx)
        ? [{ text: c.text, row: c.start_row_offset_idx, col: c.start_col_offset_idx }]
        : [],
    );
    if (!tbl || !cells.length) continue;
    const rows = K.optNum(data?.num_rows) ?? Math.max(...cells.map((c) => c.row)) + 1;
    const cols = K.optNum(data?.num_cols) ?? Math.max(...cells.map((c) => c.col)) + 1;
    const grid = Array.from({ length: rows }, () => Array.from({ length: cols }, () => ''));
    for (const c of cells) {
      const row = grid[c.row];
      if (row) row[c.col] = c.text;
    }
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
      for (let i = 0; i < val.length; ) {
        const from = at;
        let dec = content[at] ?? '';
        if (content[at] === '\r') {
          dec = '\n';
          at += content[at + 1] === '\n' ? 2 : 1;
        } else if (content[at] === '\\' && /[!-/:-@[-`{-~]/.test(content[at + 1] ?? '')) {
          dec = content[at + 1] ?? '';
          at += 2;
        } else {
          const ent =
            content[at] === '&' ? /^&(?:#\d+|#x[\da-f]+|[a-z]+);/i.exec(content.slice(at)) : null;
          const p = ent ? fromMarkdown(ent[0]).children[0] : undefined;
          const t = p?.type === 'paragraph' ? p.children[0] : undefined;
          if (ent && t?.type === 'text') {
            dec = t.value;
            at += ent[0].length;
          } else at += 1;
        }
        if (s === undefined || e === undefined || at > e || !val.startsWith(dec, i) || !dec) {
          for (let r = i; r < val.length; r += 1) rs.push({ start: null, end: null });
          break;
        }
        for (let p = 0; p < dec.length; p += 1)
          rs.push({
            start: p === 0 ? srcStart + from : null,
            end: p === dec.length - 1 ? srcStart + at : null,
          });
        i += dec.length;
      }
      append(val, node.type === 'inlineCode' ? [] : rs);
    } else if (node.type === 'break') {
      append('\n', [
        {
          start: s === undefined ? null : srcStart + s,
          end: e === undefined ? null : srcStart + e,
        },
      ]);
    }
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

function fingerprint(content: string): string {
  if (core.isTableBlock(content)) {
    const cell = (c: string) => norm(markdownDisplaySource(c).text);
    const rows = content
      .split('\n')
      .filter((l) => !core.isTableDelimiterLine(l))
      .map((l) =>
        l
          .trim()
          .replace(/^\||(?<!\\)\|$/g, '')
          .split(/(?<!\\)\|/)
          .map(cell),
      );
    return JSON.stringify(rows);
  }
  const lines = content.split('\n');
  const op = core.fenceStartMarker(lines[0] ?? '');
  const fenced = op && lines.length > 1 && core.fenceCloser(op).test(lines.at(-1) ?? '');
  return fenced ? norm(lines.slice(1, -1).join(' ')) : norm(content);
}

function anchorParsedBlocks(blocks: core.ParsedBlock[], md: string, order: string[]) {
  const isWord = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}_]/u.test(c);
  const bKind = (c: string) =>
    core.isTableBlock(c)
      ? 'table'
      : core.isFenceStart(c)
        ? 'code'
        : /^!\[[^\]]*\]\([^)]*\)$/.test(c)
          ? 'image'
          : 'text';
  const regions = core
    .markdownBlocks(md, (_l, start = 0, end = start) => ({ start, end }))
    .map((b) => {
      const { start, end } = b.locator as Range;
      const kind = bKind(b.content);
      const display =
        kind === 'text'
          ? markdownDisplaySource(md.slice(start, end), start)
          : { text: '', ranges: [] };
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
  const lineStarts = core.splitLines(md).offsets;
  const unlocated: core.ParsedBlock[] = [];
  const matches = new Map<string, Range>();

  for (const b of blocks) {
    const kind = core.isTableBlock(b.content)
      ? 'table'
      : core.isFenceStart(b.content)
        ? 'code'
        : 'text';
    let hit = false;
    for (const r of regions) {
      if (r.kind !== kind) continue;
      let range: Range | null = null;
      if (kind === 'text') {
        const needle = norm(b.content);
        const { text, ranges } = r.display;
        for (
          let at = needle ? text.indexOf(needle) : -1;
          at !== -1;
          at = text.indexOf(needle, at + 1)
        ) {
          const end = at + needle.length;
          const [f, l] = [ranges[at], ranges[end - 1]];
          if (f?.start == null || l?.end == null) continue;
          if (
            (isWord(needle[0]) && isWord(text[at - 1])) ||
            (isWord(needle.at(-1)) && isWord(text[end]))
          )
            continue;
          const cand = { start: f.start, end: l.end };
          if (!r.claims.some((c) => cand.start < c.end && c.start < cand.end)) {
            range = cand;
            break;
          }
        }
      } else if (!r.claims.length && fingerprint(r.content) === fingerprint(b.content)) {
        range = { start: r.start, end: r.end };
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
    const locator = {
      ...meta,
      startOffset: from,
      endOffset: to,
      line: core.lineAtOffset(lineStarts, from),
    };
    anchored.push({
      content: md.slice(from, to).replace(/\r\n?/g, '\n'),
      heading: r.heading,
      locator,
    });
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
  for (const b of unlocated) {
    const idx = typeof b.locator.ref === 'string' ? order.indexOf(b.locator.ref) : -1;
    const before = order.slice(0, Math.max(0, idx)).findLast((ref) => matches.has(ref));
    const after = idx < 0 ? undefined : order.slice(idx + 1).find((ref) => matches.has(ref));
    const [l, r] = [
      before ? matches.get(before) : undefined,
      after ? matches.get(after) : undefined,
    ];
    if (after && l && r && l.end <= r.start) {
      const list = between.get(after) ?? [];
      list.push(b);
      between.set(after, list);
    } else trailing.push(b);
  }
  const out = [
    ...anchored.flatMap((b) => [
      ...(typeof b.locator.ref === 'string' ? (between.get(b.locator.ref) ?? []) : []),
      b,
    ]),
    ...trailing,
  ];
  return { blocks: out, pageMap };
}

export async function parseWithDocling(input: {
  bytes: Uint8Array;
  filename: string;
  mimeType: string;
  parserUrl: string;
  parserKey?: string;
  signal?: AbortSignal;
}): Promise<core.ParsedDocument> {
  const endpoint = `${input.parserUrl.replace(/\/+$/, '')}/v1/convert/file`;
  const form = new FormData();
  form.append('files', new Blob([input.bytes], { type: input.mimeType }), input.filename);
  const fields =
    'to_formats=md,to_formats=json,do_ocr=true,do_table_structure=true,target_type=inbody,image_export_mode=embedded,include_images=true';
  for (const p of fields.split(',')) form.append(...(p.split('=') as [string, string]));
  const timeout = AbortSignal.timeout(DOCLING_TIMEOUT_MS);
  let res: Response;
  try {
    const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
    const headers = input.parserKey ? { 'X-Api-Key': input.parserKey } : undefined;
    res = await fetch(endpoint, {
      method: 'POST',
      body: form,
      redirect: 'manual',
      signal,
      ...(headers ? { headers } : {}),
    });
  } catch (err) {
    if (input.signal?.aborted) throw pErr('aborted', 'Docling 解析已取消');
    if (timeout.aborted) throw pErr('upstream_http', `Docling 超过 ${DOCLING_TIMEOUT_MS}ms 未响应`);
    throw pErr('upstream_http', `请求 Docling 失败: ${errorText(err)}`);
  }
  if ([301, 302, 303, 307, 308].includes(res.status)) {
    await res.body?.cancel();
    throw pErr('redirect', `Docling 返回重定向 ${res.status}，需要把 ${endpoint} 指向最终地址`);
  }
  if (!res.ok)
    throw pErr(
      'upstream_http',
      `Docling 返回 HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`,
    );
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
  const suffix = detail ? `: ${detail}` : '';
  if (raw.status in STATUS_ERR) {
    const [code, msg] = STATUS_ERR[raw.status as keyof typeof STATUS_ERR];
    throw pErr(code, `${msg}${suffix}`);
  }
  if (raw.status !== 'success')
    throw pErr('invalid_response', `Docling 响应状态未知: ${raw.status}`);

  const doc = isRecord(raw.document) ? raw.document : undefined;
  if (!doc?.json_content)
    throw pErr('invalid_response', 'Docling 成功响应缺少 document.json_content');
  if (!isRecord(doc.json_content)) throw pErr('invalid_response', 'Docling json_content 无效');
  const json = doc.json_content;
  const embedded: Array<{ image: core.ParsedImage; payload: string }> = [];
  for (const [i, pic] of recArr(json.pictures).entries()) {
    const img = isRecord(pic.image) ? pic.image : undefined;
    const m = DATA_URI.exec(K.str(img?.uri));
    const page = K.optNum(recArr(pic.prov)[0]?.page_no);
    if (!m || !num(page)) continue;
    const payload = m[2] ?? '';
    const bytes = Buffer.from(payload, 'base64');
    if (!bytes.length) continue;
    const mimeType = m[1] ?? K.optStr(img?.mimetype) ?? 'application/octet-stream';
    const ext = mimeType.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'bin';
    embedded.push({
      image: { name: `image-${i + 1}.${ext}`, data: bytes, mimeType, page },
      payload: payload.replace(/\s+/g, ''),
    });
  }
  const byPayload = new Map(embedded.map(({ image, payload }) => [payload, image.name]));
  const markdown = (K.optStr(doc.md_content) ?? '').replace(MD_DATA_IMG, (_, p: string) => {
    const name = byPayload.get(p.replace(/\s+/g, ''));
    return name ? `![${name}](images/${name})` : '<!-- image -->';
  });
  const blocks = doclingBlocks(json);
  if (!blocks.length && !markdown.trim())
    throw pErr('invalid_response', 'Docling 响应没有任何可索引内容');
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
      return {
        ...b,
        locator: {
          ...b.locator,
          startOffset: s,
          endOffset: e,
          line: core.lineAtOffset(lineStarts, s),
        },
      };
    });
    return { markdown: finalMd, blocks: located, images, pageMap };
  }
  const anchored = anchorParsedBlocks(blocks, markdown, orderedRefs(json, false));
  return { markdown, blocks: anchored.blocks, images, pageMap: anchored.pageMap };
}
