import * as core from '@agentport/core';
import {
  errorText,
  type KnowledgeAudioMetadata,
  type KnowledgeChunkStrategy,
  type KnowledgeLocator,
} from '@agentport/shared';
import { parse as parseCsv } from 'csv-parse/sync';

import * as K from './connector-kit.js';
import { parseWithDocling } from './docling.js';
import { extractOoxmlLocal, extractPdfLocal } from './local-extract.js';
import { assertUsableImage } from './sdk-jobs.js';

export type { ParsedDocument, ParsedImage } from '@agentport/core';
export { KnowledgeParseError } from '@agentport/core';

export interface ChunkDraft {
  kind: 'text' | 'table' | 'image';
  heading: string | null;
  content: string;
  pageFrom: number | null;
  pageTo: number | null;
  parentOrdinal?: number | null;
  indexRole?: 'leaf' | 'parent';
  locator?: KnowledgeLocator | null;
  metadata?: Record<string, unknown>;
  generatedQuestions?: string[];
  searchText?: string;
  embedding?: number[] | null;
}

const num = (v: unknown): v is number => typeof v === 'number';
const pErr = (code: ConstructorParameters<typeof core.KnowledgeParseError>[0], msg: string) =>
  new core.KnowledgeParseError(code, msg);
const emptyDoc = (markdown: string, blocks: core.ParsedBlock[]): core.ParsedDocument => ({
  markdown,
  images: [],
  pageMap: [],
  blocks,
});

function sniffImage(b: Uint8Array) {
  const s = Buffer.from(b.subarray(0, 12)).toString('latin1');
  if (b.length >= 8 && s.startsWith('\x89PNG\r\n\x1a\n')) return { mimeType: 'image/png', ext: 'png' };
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mimeType: 'image/jpeg', ext: 'jpg' };
  if (s.startsWith('GIF87a') || s.startsWith('GIF89a')) return { mimeType: 'image/gif', ext: 'gif' };
  if (b.length >= 12 && s.startsWith('RIFF') && s.slice(8, 12) === 'WEBP')
    return { mimeType: 'image/webp', ext: 'webp' };
  return null;
}

function detectFormat(filename: string, mimeType: string) {
  const [m, e] = [(mimeType.split(';')[0] ?? '').trim().toLowerCase(), K.extName(filename)];
  if (/^text\/(x-)?markdown$/.test(m) || e === 'md' || e === 'markdown') return 'md';
  if (m === 'text/html' || m === 'application/xhtml+xml' || /^(x?html|htm)$/.test(e)) return 'html';
  if (m === 'text/csv' || m === 'application/csv' || e === 'csv') return 'csv';
  if (m === 'application/json' || m.endsWith('+json') || e === 'json') return 'json';
  if (m === 'text/plain' || m === 'text/x-log' || /^(txt|text|log)$/.test(e)) return 'txt';
  if (m === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' || e === 'docx') return 'docx';
  if (m === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' || e === 'xlsx') return 'xlsx';
  if (m === 'application/vnd.openxmlformats-officedocument.presentationml.presentation' || e === 'pptx') return 'pptx';
  if (m === 'application/pdf' || e === 'pdf') return 'pdf';
  return 'docling';
}

const HTML_REMOVE_TAGS =
  'head,title,script,style,noscript,template,nav,footer,aside,iframe,svg,canvas,form,button,input,select,textarea'.split(
    ',',
  );
const htmlTurndown = K.createTurndown(HTML_REMOVE_TAGS);
htmlTurndown.addRule('gfmTable', {
  filter: 'table',
  replacement: (_c, node) => {
    if (!('getElementsByTagName' in node && typeof node.getElementsByTagName === 'function')) return '';
    type TrEl = { childNodes: ArrayLike<{ nodeType: number; nodeName: string; textContent: string | null }> };
    const trs = (node as { getElementsByTagName(t: string): ArrayLike<TrEl> }).getElementsByTagName('tr');
    const rows = Array.from(trs)
      .map((r) =>
        Array.from(r.childNodes)
          .filter((c) => c.nodeType === 1 && /^(TD|TH)$/.test(c.nodeName))
          .map((c) => c.textContent ?? ''),
      )
      .filter((r) => r.length > 0);
    return rows.length ? `\n\n${K.renderMarkdownTable(rows)}\n\n` : '';
  },
});

function htmlToMarkdown(html: string): string {
  return K.normMd(htmlTurndown.turndown(html).replace(/[ \t]+\n/g, '\n'));
}

async function parseAudio({
  bytes,
  filename,
  mimeType,
  asr,
  asrProfileName,
  signal,
}: {
  bytes: Uint8Array;
  filename: string;
  mimeType: string;
  asr: core.AsrProfile;
  asrProfileName: string;
  signal?: AbortSignal;
}): Promise<core.ParsedDocument & { audio: KnowledgeAudioMetadata }> {
  const abortErr = () => pErr('aborted', '音频转录已取消');
  if (signal?.aborted) throw abortErr();
  const tr = await core.transcribeAudio(asr, { data: bytes, filename, mimeType }, signal).catch((err: unknown) => {
    if (signal?.aborted) throw abortErr();
    throw err;
  });
  if (signal?.aborted) throw abortErr();
  const base = {
    protocol: 'openai_transcriptions' as const,
    profileName: asrProfileName,
    model: asr.model,
    durationMs: tr.durationMs,
  };
  const segs = tr.segments.map((s, index) => ({ ...s, index, text: s.text.trim() })).filter((s) => s.text !== '');
  if (segs.length) {
    const blocks: core.ParsedBlock[] = [];
    const audioSegs: KnowledgeAudioMetadata['segments'] = [];
    let [markdown, off] = ['', 0];
    for (const s of segs) {
      if (markdown) [markdown, off] = [`${markdown}\n\n`, off + 2];
      const start = off;
      markdown += s.text;
      off += s.text.length;
      const span = { startOffset: start, endOffset: off, timeFromMs: s.timeFromMs, timeToMs: s.timeToMs };
      blocks.push({ content: s.text, heading: '', locator: { ...span, ref: `asr:segment:${s.index}` } });
      audioSegs.push(span);
    }
    return { ...emptyDoc(markdown, blocks), audio: { ...base, segments: audioSegs } };
  }
  const text = tr.text.trim();
  if (!text) throw pErr('invalid_input', '音频没有可索引的语音文本');
  const loc = { startOffset: 0, endOffset: text.length };
  return { ...emptyDoc(text, [{ content: text, heading: '', locator: loc }]), audio: { ...base, segments: [] } };
}

export async function parseKnowledgeFile({
  filename,
  mimeType,
  data,
  parser,
  signal,
  asr,
  asrProfileName,
  forceOcr,
  forceDocling,
  pdftotextPath,
}: {
  filename: string;
  mimeType: string;
  data: Buffer;
  parser?: { url?: string | undefined; key?: string | undefined } | undefined;
  signal?: AbortSignal;
  asr?: core.AsrProfile;
  asrProfileName?: string;
  forceOcr?: boolean;
  forceDocling?: boolean;
  pdftotextPath?: string;
}): Promise<core.ParsedDocument> {
  const bytes = new Uint8Array(data);
  const audio = await core.inspectKnowledgeAudio({ data: bytes, filename, mimeType });
  if (audio) {
    if (!asr || !asrProfileName) throw pErr('invalid_input', '知识库没有可用的音频转录模型');
    return parseAudio({
      bytes,
      filename,
      mimeType: audio.mimeType,
      asr,
      asrProfileName,
      ...(signal ? { signal } : {}),
    });
  }
  if (signal?.aborted) throw pErr('aborted', '解析已取消');
  const sniffed = sniffImage(bytes);
  const declared = (mimeType.split(';')[0] ?? '').trim().toLowerCase();
  if (sniffed) {
    const norm = declared === 'image/jpg' ? 'image/jpeg' : declared;
    if (norm.startsWith('image/') && norm !== sniffed.mimeType)
      throw pErr('invalid_input', `图片声明为 ${declared}，实际内容是 ${sniffed.mimeType}`);
    await assertUsableImage({ mimeType: sniffed.mimeType, data: bytes }).catch((e: unknown) => {
      throw pErr('invalid_input', errorText(e));
    });
    const name = `image-1.${sniffed.ext}`;
    const ref = `![${name}](images/${name})`;
    return {
      markdown: ref,
      images: [{ name, data: bytes, mimeType: sniffed.mimeType, page: 1 }],
      pageMap: [],
      blocks: [{ content: ref, heading: '', locator: { page: 1, kind: 'image' } }],
    };
  }
  const parserUrl = parser?.url;
  if (declared.startsWith('image/') && !parserUrl)
    throw pErr('unsupported', `${filename}（${mimeType}）不是受支持的图片格式（PNG/JPEG/GIF/WebP）`);
  const fmt = detectFormat(filename, mimeType);
  if (!forceDocling && (fmt === 'docx' || fmt === 'xlsx' || fmt === 'pptx')) {
    const localDoc = extractOoxmlLocal(fmt, bytes);
    if (localDoc) return localDoc;
  }
  if (!forceDocling && fmt === 'pdf' && !forceOcr) {
    const localPdf = await extractPdfLocal(bytes, { signal, pdftotextPath });
    if (signal?.aborted) throw pErr('aborted', '解析已取消');
    if (localPdf) return localPdf;
  }
  if (forceDocling || fmt === 'docling' || fmt === 'docx' || fmt === 'xlsx' || fmt === 'pptx' || fmt === 'pdf') {
    if (!parserUrl) throw pErr('parser_unavailable', `${filename}（${mimeType}）需要配置 Docling 解析服务`);
    return parseWithDocling({
      bytes,
      filename,
      mimeType,
      parserUrl,
      ...(parser?.key ? { parserKey: parser.key } : {}),
      ...(signal ? { signal } : {}),
    });
  }
  const text = new TextDecoder('utf-8').decode(bytes);
  const mdLoc =
    (extra?: Record<string, unknown>) =>
    (line: number, startOffset = 0, endOffset = startOffset) => ({
      page: 'unknown',
      ...extra,
      line,
      startOffset,
      endOffset,
    });
  const one = (md: string, extra: Record<string, unknown>) =>
    emptyDoc(md, [
      {
        content: md,
        heading: '',
        locator: { page: 'unknown', ...extra, startOffset: 0, endOffset: md.length, line: 1 },
      },
    ]);
  if (fmt === 'md') return emptyDoc(text, core.markdownBlocks(text, mdLoc()));
  if (fmt === 'html') {
    const md = htmlToMarkdown(text);
    return emptyDoc(md, core.markdownBlocks(md, mdLoc({ kind: 'html' })));
  }
  if (fmt === 'txt') {
    const ls = core.splitLines(text).offsets;
    let cur = 0;
    const blocks = text
      .split(/\n\s*\n/)
      .map((p) => p.trim())
      .filter(Boolean)
      .map((content) => {
        const startOffset = text.indexOf(content, cur);
        cur = startOffset + content.length;
        return {
          content,
          heading: '',
          locator: { page: 'unknown', startOffset, endOffset: cur, line: core.lineAtOffset(ls, startOffset) },
        };
      });
    return emptyDoc(text, blocks);
  }
  if (fmt === 'csv') {
    let rows: string[][];
    const opts = {
      bom: true,
      skip_empty_lines: true,
      relax_column_count: true,
      record_delimiter: ['\r\n', '\n', '\r'],
      cast: false,
      trim: false,
    };
    try {
      rows = parseCsv(text, opts);
    } catch (e) {
      throw pErr('invalid_input', `CSV 解析失败: ${errorText(e)}`);
    }
    const clean = rows.filter((r) => r.some((v) => v.trim() !== ''));
    if (!clean.length) throw pErr('invalid_input', 'CSV 文件没有可解析的行');
    return one(K.renderMarkdownTable(clean), { kind: 'csv', rows: clean.length - 1 });
  }
  let val: unknown;
  try {
    val = JSON.parse(text);
  } catch (e) {
    throw pErr('invalid_input', `JSON 解析失败: ${errorText(e)}`);
  }
  return one(`\`\`\`json\n${JSON.stringify(val, null, 2)}\n\`\`\``, { kind: 'json' });
}

function findPageAt(pageMap: core.ParsedDocument['pageMap'], offset: number) {
  if (pageMap.length <= 8) return pageMap.find((e) => offset >= e.startOffset && offset < e.endOffset);
  let [lo, hi] = [0, pageMap.length - 1];
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const e = pageMap[mid];
    if (!e) break;
    if (offset < e.startOffset) hi = mid - 1;
    else if (offset >= e.endOffset) lo = mid + 1;
    else return e;
  }
  return undefined;
}

export function chunkMarkdown(
  markdown: string,
  pageMap: core.ParsedDocument['pageMap'],
  opts: {
    chunkTokens: number;
    overlap: number;
    strategy?: KnowledgeChunkStrategy | undefined;
    separators?: readonly string[] | undefined;
    parentChildEnabled?: boolean | undefined;
    parentChunkTokens?: number | undefined;
  },
  parsedBlocks?: core.ParsedDocument['blocks'],
): { strategyUsed: core.ResolvedChunkStrategy; drafts: ChunkDraft[] } {
  const res = core.chunkMarkdownWithStrategy(markdown, {
    chunkSize: opts.chunkTokens,
    chunkOverlap: opts.overlap,
    strategy: opts.strategy,
    separators: opts.separators,
    parentChildEnabled: opts.parentChildEnabled,
    parentChunkTokens: opts.parentChunkTokens,
    blocks: parsedBlocks,
    locator: (line, startOffset = 0, endOffset) => {
      const r = findPageAt(pageMap, startOffset);
      return { line, startOffset, ...(endOffset !== undefined ? { endOffset } : {}), ...(r ? { page: r.page } : {}) };
    },
  });
  const drafts: ChunkDraft[] = res.chunks.map((c) => {
    const l = c.locator;
    const b = K.rec(l.bbox);
    const loc: KnowledgeLocator = {
      ...(num(l.page) ? { pageFrom: l.page } : {}),
      ...(num(l.pageTo) ? { pageTo: l.pageTo } : {}),
      ...(num(l.line) ? { lineFrom: l.line } : {}),
      ...(num(l.startOffset) ? { startOffset: l.startOffset } : {}),
      ...(num(l.endOffset) ? { endOffset: l.endOffset } : {}),
      ...(num(l.timeFromMs) && num(l.timeToMs) ? { timeFromMs: l.timeFromMs, timeToMs: l.timeToMs } : {}),
      ...(typeof l.ref === 'string' ? { parserRef: l.ref } : {}),
      ...(b && num(b.l) && num(b.t) && num(b.r) && num(b.b)
        ? { bbox: { left: b.l, top: b.t, right: b.r, bottom: b.b } }
        : {}),
      ...(c.heading ? { headingPath: c.heading.split(' > ').filter(Boolean) } : {}),
    };
    const isParent = c.indexRole === 'parent';
    return {
      kind: isParent
        ? 'text'
        : (c.kind !== undefined ? c.kind === 'table' : core.isTableBlock(c.content))
          ? 'table'
          : 'text',
      heading: c.heading || null,
      content: c.content,
      pageFrom: loc.pageFrom ?? null,
      pageTo: loc.pageTo ?? null,
      parentOrdinal: c.parentOrdinal,
      indexRole: c.indexRole,
      locator: loc,
      ...(isParent ? { searchText: '', embedding: null } : {}),
    };
  });
  return { strategyUsed: res.strategyUsed, drafts };
}
