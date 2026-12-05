import * as core from '@agentport/core';
import { isRecord } from '@agentport/core/record';
import { errorText, type KnowledgeAudioMetadata, type KnowledgeLocator } from '@agentport/shared';
import { parse as parseCsv } from 'csv-parse/sync';
import * as K from './connector-kit.js';
import { parseWithDocling } from './docling.js';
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
  if (b.length >= 8 && s.startsWith('\x89PNG\r\n\x1a\n'))
    return { mimeType: 'image/png', ext: 'png' };
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff)
    return { mimeType: 'image/jpeg', ext: 'jpg' };
  if (s.startsWith('GIF87a') || s.startsWith('GIF89a'))
    return { mimeType: 'image/gif', ext: 'gif' };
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
  return 'docling';
}

function htmlToMarkdown(html: string): string {
  const drop =
    'head,title,script,style,noscript,template,nav,footer,aside,iframe,svg,canvas,form,button,input,select,textarea';
  const s = K.createTurndown(drop.split(','));
  s.addRule('gfmTable', {
    filter: 'table',
    replacement: (_c, node) => {
      if (!('getElementsByTagName' in node && typeof node.getElementsByTagName === 'function'))
        return '';
      type TrEl = {
        childNodes: ArrayLike<{ nodeType: number; nodeName: string; textContent: string | null }>;
      };
      const trs = (
        node as { getElementsByTagName(t: string): ArrayLike<TrEl> }
      ).getElementsByTagName('tr');
      const cells = (r: TrEl) =>
        Array.from(r.childNodes)
          .filter((c) => c.nodeType === 1 && /^(TD|TH)$/.test(c.nodeName))
          .map((c) => c.textContent ?? '');
      const rows = Array.from(trs)
        .map(cells)
        .filter((r) => r.length > 0);
      return rows.length ? `\n\n${K.renderMarkdownTable(rows)}\n\n` : '';
    },
  });
  return s
    .turndown(html)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function parseAudio(input: {
  bytes: Uint8Array;
  filename: string;
  mimeType: string;
  asr: core.AsrProfile;
  asrProfileName: string;
  signal?: AbortSignal;
}): Promise<core.ParsedDocument & { audio: KnowledgeAudioMetadata }> {
  const abortErr = () => pErr('aborted', '音频转录已取消');
  if (input.signal?.aborted) throw abortErr();
  const tr = await core
    .transcribeAudio(
      input.asr,
      { data: input.bytes, filename: input.filename, mimeType: input.mimeType },
      input.signal,
    )
    .catch((err: unknown) => {
      if (input.signal?.aborted) throw abortErr();
      throw err;
    });
  if (input.signal?.aborted) throw abortErr();
  const base = {
    protocol: 'openai_transcriptions' as const,
    profileName: input.asrProfileName,
    model: input.asr.model,
    durationMs: tr.durationMs,
  };
  const segs = tr.segments
    .map((s, index) => ({ ...s, index, text: s.text.trim() }))
    .filter((s) => s.text !== '');
  if (segs.length) {
    const [blocks, audioSegs]: [core.ParsedBlock[], KnowledgeAudioMetadata['segments']] = [[], []];
    let [markdown, off] = ['', 0];
    for (const s of segs) {
      if (markdown) {
        markdown += '\n\n';
        off += 2;
      }
      const start = off;
      markdown += s.text;
      off += s.text.length;
      const span = {
        startOffset: start,
        endOffset: off,
        timeFromMs: s.timeFromMs,
        timeToMs: s.timeToMs,
      };
      blocks.push({
        content: s.text,
        heading: '',
        locator: { ...span, ref: `asr:segment:${s.index}` },
      });
      audioSegs.push(span);
    }
    return { ...emptyDoc(markdown, blocks), audio: { ...base, segments: audioSegs } };
  }
  const text = tr.text.trim();
  if (!text) throw pErr('invalid_input', '音频没有可索引的语音文本');
  return {
    ...emptyDoc(text, [
      { content: text, heading: '', locator: { startOffset: 0, endOffset: text.length } },
    ]),
    audio: { ...base, segments: [] },
  };
}

async function parseDocument(input: {
  bytes: Uint8Array;
  filename: string;
  mimeType: string;
  parserUrl?: string;
  parserKey?: string;
  signal?: AbortSignal;
}): Promise<core.ParsedDocument> {
  if (input.signal?.aborted) throw pErr('aborted', '解析已取消');
  const sniffed = sniffImage(input.bytes);
  const declared = (input.mimeType.split(';')[0] ?? '').trim().toLowerCase();
  if (sniffed) {
    const norm = declared === 'image/jpg' ? 'image/jpeg' : declared;
    if (norm.startsWith('image/') && norm !== sniffed.mimeType)
      throw pErr('invalid_input', `图片声明为 ${declared}，实际内容是 ${sniffed.mimeType}`);
    await assertUsableImage({ mimeType: sniffed.mimeType, data: input.bytes }).catch(
      (e: unknown) => {
        throw pErr('invalid_input', errorText(e));
      },
    );
    const name = `image-1.${sniffed.ext}`;
    const ref = `![${name}](images/${name})`;
    const img = { name, data: input.bytes, mimeType: sniffed.mimeType, page: 1 };
    return {
      markdown: ref,
      images: [img],
      pageMap: [],
      blocks: [{ content: ref, heading: '', locator: { page: 1, kind: 'image' } }],
    };
  }
  if (declared.startsWith('image/') && !input.parserUrl)
    throw pErr(
      'unsupported',
      `${input.filename}（${input.mimeType}）不是受支持的图片格式（PNG/JPEG/GIF/WebP）`,
    );
  const fmt = detectFormat(input.filename, input.mimeType);
  if (fmt === 'docling') {
    if (!input.parserUrl)
      throw pErr(
        'parser_unavailable',
        `${input.filename}（${input.mimeType}）需要配置 Docling 解析服务`,
      );
    return parseWithDocling({ ...input, parserUrl: input.parserUrl });
  }
  const text = new TextDecoder('utf-8').decode(input.bytes);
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
          locator: {
            page: 'unknown',
            startOffset,
            endOffset: cur,
            line: core.lineAtOffset(ls, startOffset),
          },
        };
      });
    return emptyDoc(text, blocks);
  }
  if (fmt === 'csv') {
    let rows: string[][];
    const csvOpts = {
      bom: true,
      skip_empty_lines: true,
      relax_column_count: true,
      record_delimiter: ['\r\n', '\n', '\r'],
      cast: false,
      trim: false,
    };
    try {
      rows = parseCsv(text, csvOpts);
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

export function createParsingAdapter(
  options: { parserUrl?: string | undefined; parserKey?: string | undefined } = {},
) {
  const docOpts = {
    ...(options.parserUrl ? { parserUrl: options.parserUrl } : {}),
    ...(options.parserKey ? { parserKey: options.parserKey } : {}),
  };
  return {
    parse: async (input: {
      filename: string;
      mimeType: string;
      data: Buffer;
      signal?: AbortSignal;
      asr?: core.AsrProfile;
      asrProfileName?: string;
    }): Promise<core.ParsedDocument> => {
      const bytes = new Uint8Array(input.data);
      const audio = await core.inspectKnowledgeAudio({
        data: bytes,
        filename: input.filename,
        mimeType: input.mimeType,
      });
      const base = {
        bytes,
        filename: input.filename,
        ...(input.signal ? { signal: input.signal } : {}),
      };
      if (audio) {
        if (!input.asr || !input.asrProfileName)
          throw pErr('invalid_input', '知识库没有可用的音频转录模型');
        return parseAudio({
          ...base,
          mimeType: audio.mimeType,
          asr: input.asr,
          asrProfileName: input.asrProfileName,
        });
      }
      return parseDocument({ ...base, mimeType: input.mimeType, ...docOpts });
    },
    chunkMarkdown: (
      markdown: string,
      pageMap: core.ParsedDocument['pageMap'],
      opts: { chunkTokens: number; overlap: number },
      parsedBlocks?: core.ParsedDocument['blocks'],
    ): ChunkDraft[] => {
      const blocks = parsedBlocks?.length
        ? parsedBlocks
        : core.markdownBlocks(markdown, (line, startOffset = 0, endOffset) => {
            const r = pageMap.find(
              (e) => startOffset >= e.startOffset && startOffset < e.endOffset,
            );
            return {
              line,
              startOffset,
              ...(endOffset !== undefined ? { endOffset } : {}),
              ...(r ? { page: r.page } : {}),
            };
          });
      return core
        .chunkBlocks(blocks, markdown, { chunkSize: opts.chunkTokens, chunkOverlap: opts.overlap })
        .map((c) => {
          const l = c.locator;
          const loc: KnowledgeLocator = {};
          if (num(l.page)) loc.pageFrom = l.page;
          if (num(l.pageTo)) loc.pageTo = l.pageTo;
          if (num(l.line)) loc.lineFrom = l.line;
          if (num(l.startOffset)) loc.startOffset = l.startOffset;
          if (num(l.endOffset)) loc.endOffset = l.endOffset;
          if (num(l.timeFromMs) && num(l.timeToMs))
            [loc.timeFromMs, loc.timeToMs] = [l.timeFromMs, l.timeToMs];
          if (typeof l.ref === 'string') loc.parserRef = l.ref;
          const b = isRecord(l.bbox) ? l.bbox : undefined;
          if (b && num(b.l) && num(b.t) && num(b.r) && num(b.b))
            loc.bbox = { left: b.l, top: b.t, right: b.r, bottom: b.b };
          if (c.heading) loc.headingPath = c.heading.split(' > ').filter(Boolean);
          return {
            kind: core.isTableBlock(c.content) ? ('table' as const) : ('text' as const),
            heading: c.heading || null,
            content: c.content,
            pageFrom: loc.pageFrom ?? null,
            pageTo: loc.pageTo ?? null,
            locator: loc,
          };
        });
    },
  };
}
