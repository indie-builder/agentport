import * as core from '@agentport/core';
import { isRecord } from '@agentport/core/record';
import { errorText } from '@agentport/shared';

import type { OnDemandContainerController } from '../infra/on-demand-containers.js';
import * as K from './connector-kit.js';

const DOCLING_TIMEOUT_MS = 10 * 60 * 1000;
const DATA_URI = /^data:([a-z0-9.+/-]+);base64,([a-z0-9+/=\s]+)$/i;
const STATUS_ERR = {
  partial_success: ['partial_success', 'Docling 部分成功'],
  skipped: ['unsupported', 'Docling 跳过了该文件'],
  failure: ['upstream_failure', 'Docling 解析失败'],
} as const;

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

function orderedRefs(raw: Record<string, unknown>): string[] {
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

    const rendered = renderDoclingJson(json, picByIndex);
    if (!rendered.blocks.length && !rendered.markdown.trim())
      throw pErr('invalid_response', 'Docling 响应没有任何可索引内容');
    return { ...rendered, images };
  } finally {
    release();
  }
}
