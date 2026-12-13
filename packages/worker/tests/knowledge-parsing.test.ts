import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadConfig } from '../src/config.js';
import { configureDoclingConcurrency, markdownDisplaySource, parseWithDocling } from '../src/knowledge/docling.js';
import { buildPdfFastDocument, extractOoxmlLocal, extractPdfLocal } from '../src/knowledge/local-extract.js';
import { KnowledgeParseError, parseKnowledgeFile } from '../src/knowledge/parsing.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  configureDoclingConcurrency(1);
  while (cleanups.length) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function buildZip(entries: Record<string, string | Uint8Array>, compress = true): Buffer {
  const enc = new TextEncoder();
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const [name, raw] of Object.entries(entries)) {
    const nameBytes = Buffer.from(name, 'utf8');
    const data = typeof raw === 'string' ? enc.encode(raw) : new Uint8Array(raw);
    const crc = Bun.hash.crc32(data) >>> 0;
    const payload = compress ? Bun.deflateSync(data) : data;
    const method = compress ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.byteLength, 18);
    local.writeUInt32LE(data.byteLength, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);

    localParts.push(local, nameBytes, Buffer.from(payload));

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.byteLength, 20);
    central.writeUInt32LE(data.byteLength, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);

    centralParts.push(central, nameBytes);
    offset += local.length + nameBytes.length + payload.byteLength;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(entries).length, 8);
  eocd.writeUInt16LE(Object.keys(entries).length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function makeFakePdftotext(scriptBody: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'pdftotext-stub-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'pdftotext');
  writeFileSync(bin, `#!/bin/sh\n${scriptBody}\n`, 'utf8');
  chmodSync(bin, 0o755);
  return bin;
}

function startDoclingServer(handler: (req: Request) => Response | Promise<Response>): {
  url: string;
  getCalls: () => number;
} {
  let calls = 0;
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (req) => {
      calls += 1;
      return handler(req);
    },
  });
  cleanups.push(() => server.stop(true));
  return { url: server.url.toString().replace(/\/+$/, ''), getCalls: () => calls };
}

describe('local OOXML fast-path extraction', () => {
  test('extracts DOCX headings, paragraphs, list items, entities, sdt, and tables without calling Docling', async () => {
    const docx = buildZip({
      'word/styles.xml': `<w:styles><w:style w:styleId="CustomH2"><w:name w:val="heading 2"/></w:style></w:styles>`,
      'word/document.xml': `<w:document><w:body>
        <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Architecture Overview</w:t></w:r></w:p>
        <w:p><w:r><w:t>Alpha &amp; Beta &lt;v2&gt;</w:t></w:r><w:del><w:r><w:delText>removed</w:delText></w:r></w:del></w:p>
        <w:p><w:pPr><w:pStyle w:val="CustomH2"/></w:pPr><w:r><w:t>Key Points</w:t></w:r></w:p>
        <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/></w:numPr></w:pPr><w:r><w:t>First bullet</w:t></w:r></w:p>
        <w:sdt><w:sdtContent><w:p><w:r><w:t>Inside content control</w:t></w:r></w:p></w:sdtContent></w:sdt>
        <w:tbl>
          <w:tr><w:tc><w:p><w:r><w:t>Name</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Value</w:t></w:r></w:p></w:tc></w:tr>
          <w:tr><w:tc><w:p><w:r><w:t>Latency</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>12ms</w:t></w:r></w:p></w:tc></w:tr>
        </w:tbl>
      </w:body></w:document>`,
    });

    const docling = startDoclingServer(() => new Response('should not be called', { status: 500 }));
    const parsed = await parseKnowledgeFile({
      filename: 'spec.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      data: docx,
      parser: { url: docling.url },
    });

    expect(docling.getCalls()).toBe(0);
    expect(parsed.markdown).toContain('# Architecture Overview');
    expect(parsed.markdown).toContain('Alpha & Beta <v2>');
    expect(parsed.markdown).not.toContain('removed');
    expect(parsed.markdown).toContain('## Key Points');
    expect(parsed.markdown).toContain('- First bullet');
    expect(parsed.markdown).toContain('Inside content control');
    expect(parsed.markdown).toContain('| Name | Value |');
    expect(parsed.markdown).toContain('| Latency | 12ms |');
    expect(parsed.blocks.length).toBeGreaterThan(0);
  });

  test('extracts XLSX sheets with shared strings, inline strings, booleans, and sparse columns', async () => {
    const xlsx = buildZip({
      'xl/workbook.xml': `<workbook><sheets><sheet name="Sales Q1" r:id="rId1"/><sheet name="Empty" r:id="rId2"/></sheets></workbook>`,
      'xl/_rels/workbook.xml.rels': `<Relationships>
        <Relationship Id="rId1" Target="worksheets/sheet1.xml"/>
        <Relationship Id="rId2" Target="worksheets/sheet2.xml"/>
      </Relationships>`,
      'xl/sharedStrings.xml': `<sst>
        <si><t>Region</t><rPh sb="0" eb="1"><t>ignored</t></rPh></si>
        <si><t>Revenue</t></si>
        <si><t>APAC</t></si>
      </sst>`,
      'xl/worksheets/sheet1.xml': `<worksheet><sheetData>
        <row r="1">
          <c r="A1" t="s"><v>0</v></c>
          <c r="B1" t="s"><v>1</v></c>
          <c r="D1" t="inlineStr"><is><t>Active</t></is></c>
        </row>
        <row r="2">
          <c r="A2" t="s"><v>2</v></c>
          <c r="B2"><v>12800</v></c>
          <c r="D2" t="b"><v>1</v></c>
        </row>
      </sheetData></worksheet>`,
      'xl/worksheets/sheet2.xml': `<worksheet><sheetData/></worksheet>`,
    });

    const parsed = await parseKnowledgeFile({
      filename: 'metrics.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      data: xlsx,
    });

    expect(parsed.markdown).toContain('## Sales Q1');
    expect(parsed.markdown).not.toContain('## Empty');
    expect(parsed.markdown).not.toContain('ignored');
    expect(parsed.markdown).toContain('| Region | Revenue |  | Active |');
    expect(parsed.markdown).toContain('| APAC | 12800 |  | TRUE |');
  });

  test('extracts PPTX slides in presentation order with tables, notes, and pageMap', async () => {
    const pptx = buildZip(
      {
        'ppt/presentation.xml': `<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId1"/></p:sldIdLst></p:presentation>`,
        'ppt/_rels/presentation.xml.rels': `<Relationships>
          <Relationship Id="rId1" Target="slides/slide2.xml"/>
          <Relationship Id="rId2" Target="slides/slide1.xml"/>
        </Relationships>`,
        'ppt/slides/slide1.xml': `<p:sld><p:cSld><p:spTree>
          <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Kickoff Deck</a:t></a:r></a:p></p:txBody></p:sp>
          <p:sp><p:txBody><a:p><a:r><a:t>Agenda item one</a:t></a:r></a:p></p:txBody></p:sp>
        </p:spTree></p:cSld></p:sld>`,
        'ppt/slides/_rels/slide1.xml.rels': `<Relationships><Relationship Id="rId1" Target="../notesSlides/notesSlide1.xml"/></Relationships>`,
        'ppt/notesSlides/notesSlide1.xml': `<p:notes><p:cSld><p:spTree>
          <p:sp><p:txBody><a:p><a:r><a:t>Speaker reminder note</a:t></a:r></a:p></p:txBody></p:sp>
        </p:spTree></p:cSld></p:notes>`,
        'ppt/slides/slide2.xml': `<p:sld><p:cSld><p:spTree>
          <p:graphicFrame><a:graphic><a:graphicData><a:tbl>
            <a:tr><a:tc><a:txBody><a:p><a:r><a:t>KPI</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>Target</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
            <a:tr><a:tc><a:txBody><a:p><a:r><a:t>Uptime</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>99.9%</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
          </a:tbl></a:graphicData></a:graphic></p:graphicFrame>
        </p:spTree></p:cSld></p:sld>`,
      },
      false,
    );

    const parsed = await parseKnowledgeFile({
      filename: 'deck.pptx',
      mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      data: pptx,
    });

    expect(parsed.markdown).toContain('## Slide 1: Kickoff Deck');
    expect(parsed.markdown).toContain('Agenda item one');
    expect(parsed.markdown).toContain('> Speaker reminder note');
    expect(parsed.markdown).toContain('## Slide 2');
    expect(parsed.markdown).toContain('| Uptime | 99.9% |');
    expect(parsed.pageMap.map((p) => p.page)).toEqual([1, 2]);
  });

  test('falls back to Docling when OOXML is corrupt, empty, or image-only', async () => {
    const docling = startDoclingServer(() =>
      Response.json({
        status: 'success',
        document: {
          json_content: {
            body: { children: [{ $ref: '#/texts/0' }] },
            texts: [{ self_ref: '#/texts/0', label: 'text', text: 'Docling fallback body', prov: [{ page_no: 1 }] }],
            tables: [],
            pictures: [],
          },
        },
      }),
    );

    const corruptRes = await parseKnowledgeFile({
      filename: 'broken.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      data: Buffer.from('not a zip file'),
      parser: { url: docling.url },
    });
    expect(corruptRes.markdown).toBe('Docling fallback body');

    const imageOnlyDocx = buildZip({
      'word/document.xml': `<w:document><w:body><w:p><w:r><w:t>Fig 1</w:t></w:r></w:p></w:body></w:document>`,
      'word/media/image1.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    });
    expect(extractOoxmlLocal('docx', imageOnlyDocx)).toBeNull();
    const imgFallback = await parseKnowledgeFile({
      filename: 'scanned.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      data: imageOnlyDocx,
      parser: { url: docling.url },
    });
    expect(imgFallback.markdown).toBe('Docling fallback body');
    expect(docling.getCalls()).toBe(2);
  });
});

describe('PDF fast/slow path routing', () => {
  test('uses local fast path for dense digital PDF and preserves pageMap without calling Docling', async () => {
    const page1 = 'Page one contains rich digital technical documentation for Agentport knowledge indexing.';
    const page2 = 'Page two continues with architecture details, latency targets, and memory constraints.';
    const fakeBin = makeFakePdftotext(`printf '%s\\f%s\\f' "${page1}" "${page2}"`);
    const docling = startDoclingServer(() => new Response('unexpected', { status: 500 }));

    const parsed = await parseKnowledgeFile({
      filename: 'handbook.pdf',
      mimeType: 'application/pdf',
      data: Buffer.from('%PDF-1.7 fake'),
      parser: { url: docling.url },
      pdftotextPath: fakeBin,
    });

    expect(docling.getCalls()).toBe(0);
    expect(parsed.markdown).toContain(page1);
    expect(parsed.markdown).toContain(page2);
    expect(parsed.pageMap.map((p) => p.page)).toEqual([1, 2]);
    expect(parsed.blocks[0]?.locator.page).toBe(1);
    expect(parsed.blocks[1]?.locator.page).toBe(2);
  });

  test('falls back to Docling for scanned/low-density PDF, garbled fonts, command failure, or forceOcr', async () => {
    expect(buildPdfFastDocument('short\f\f')).toBeNull();
    expect(buildPdfFastDocument(`${'a'.repeat(80)}\f\f\f\f`)).toBeNull();
    expect(buildPdfFastDocument(`${'\uFFFD'.repeat(10)}${'a'.repeat(50)}`)).toBeNull();

    const docling = startDoclingServer(() =>
      Response.json({
        status: 'success',
        document: {
          json_content: {
            body: { children: [{ $ref: '#/texts/0' }] },
            texts: [{ self_ref: '#/texts/0', label: 'text', text: 'OCR extracted text', prov: [{ page_no: 1 }] }],
            tables: [],
            pictures: [],
          },
        },
      }),
    );

    const scannedBin = makeFakePdftotext(`printf '1\\f2\\f'`);
    const scannedRes = await parseKnowledgeFile({
      filename: 'scan.pdf',
      mimeType: 'application/pdf',
      data: Buffer.from('%PDF-1.7 scan'),
      parser: { url: docling.url },
      pdftotextPath: scannedBin,
    });
    expect(scannedRes.markdown).toBe('OCR extracted text');

    const denseBin = makeFakePdftotext(
      `printf 'This is a dense digital PDF page with plenty of searchable text for fast extraction.\\f'`,
    );
    const forcedRes = await parseKnowledgeFile({
      filename: 'force-ocr.pdf',
      mimeType: 'application/pdf',
      data: Buffer.from('%PDF-1.7 dense'),
      parser: { url: docling.url },
      pdftotextPath: denseBin,
      forceOcr: true,
    });
    expect(forcedRes.markdown).toBe('OCR extracted text');

    const failBin = makeFakePdftotext('exit 1');
    const failRes = await parseKnowledgeFile({
      filename: 'broken.pdf',
      mimeType: 'application/pdf',
      data: Buffer.from('%PDF-1.7 broken'),
      parser: { url: docling.url },
      pdftotextPath: failBin,
    });
    expect(failRes.markdown).toBe('OCR extracted text');
    expect(docling.getCalls()).toBe(3);

    const capped = await extractPdfLocal(Buffer.from('%PDF-1.7 big'), {
      pdftotextPath: denseBin,
      maxStdoutBytes: 16,
    });
    expect(capped).toBeNull();
  });

  test('propagates abort during PDF fast path', async () => {
    const slowBin = makeFakePdftotext('sleep 5');
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);

    let caught: unknown;
    try {
      await parseKnowledgeFile({
        filename: 'slow.pdf',
        mimeType: 'application/pdf',
        data: Buffer.from('%PDF-1.7 slow'),
        pdftotextPath: slowBin,
        signal: ac.signal,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(KnowledgeParseError);
    expect((caught as KnowledgeParseError).code).toBe('aborted');
  });
});

describe('markdownDisplaySource compact Int32Array offsets', () => {
  test('maps escapes, entities, formatting, inline code, and srcStart using Int32Array', () => {
    const md = 'Hello **world** \\* &amp; `code`   end';
    const srcStart = 100;
    const disp = markdownDisplaySource(md, srcStart);

    expect(disp.text).toBe('Hello world * & code end');
    expect(disp.starts).toBeInstanceOf(Int32Array);
    expect(disp.ends).toBeInstanceOf(Int32Array);
    expect(disp.starts.length).toBe(disp.text.length);
    expect(disp.ends.length).toBe(disp.text.length);

    // "Hello" maps to [100, 105)
    expect(disp.starts[0]).toBe(100);
    expect(disp.ends[4]).toBe(105);

    // "**world**" outer boundary expands to include "**" markers: [106, 115)
    const worldIdx = disp.text.indexOf('world');
    expect(disp.starts[worldIdx]).toBe(srcStart + md.indexOf('**world**'));
    expect(disp.ends[worldIdx + 4]).toBe(srcStart + md.indexOf('**world**') + '**world**'.length);

    // "\*" maps to 2 source bytes
    const starIdx = disp.text.indexOf('*');
    expect(disp.starts[starIdx]).toBe(srcStart + md.indexOf('\\*'));
    expect(disp.ends[starIdx]).toBe(srcStart + md.indexOf('\\*') + 2);

    // "&amp;" maps to 5 source bytes
    const ampIdx = disp.text.indexOf('&');
    expect(disp.starts[ampIdx]).toBe(srcStart + md.indexOf('&amp;'));
    expect(disp.ends[ampIdx]).toBe(srcStart + md.indexOf('&amp;') + 5);

    // Inline code outer endpoints get node position while interior chars keep -1 sentinel
    const codeIdx = disp.text.indexOf('code');
    expect(disp.starts[codeIdx]).toBe(srcStart + md.indexOf('`code`'));
    expect(disp.starts[codeIdx + 1]).toBe(-1);
    expect(disp.ends[codeIdx + 3]).toBe(srcStart + md.indexOf('`code`') + '`code`'.length);
  });

  test('stays compact on 100k+ char markdown without per-char object allocation', () => {
    const large = `${'Alpha beta gamma delta epsilon '.repeat(4_000)}end`;
    const disp = markdownDisplaySource(large);
    expect(disp.text.length).toBeGreaterThan(100_000);
    expect(disp.starts.byteLength).toBe(disp.text.length * 4);
    expect(disp.ends.byteLength).toBe(disp.text.length * 4);
    expect(disp.starts[0]).toBe(0);
    expect(disp.ends[disp.text.length - 1]).toBe(large.length);
  });
});

describe('Docling request optimization, JSON rendering, and concurrency semaphore', () => {
  test('requests json-only without duplicate md base64 and synthesizes markdown, images, blocks, and pageMap', async () => {
    const seenFormats: string[] = [];
    let imageExportMode = '';
    let includeImages = '';
    const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');

    const docling = startDoclingServer(async (req) => {
      const form = await req.formData();
      for (const v of form.getAll('to_formats')) if (typeof v === 'string') seenFormats.push(v);
      const modeVal = form.get('image_export_mode');
      const incVal = form.get('include_images');
      imageExportMode = typeof modeVal === 'string' ? modeVal : '';
      includeImages = typeof incVal === 'string' ? incVal : '';
      return Response.json({
        status: 'success',
        document: {
          json_content: {
            body: {
              children: [
                { $ref: '#/texts/0' },
                { $ref: '#/texts/1' },
                { $ref: '#/pictures/0' },
                { $ref: '#/tables/0' },
              ],
            },
            texts: [
              { self_ref: '#/texts/0', label: 'title', text: 'Quarterly Report', prov: [{ page_no: 1 }] },
              {
                self_ref: '#/texts/1',
                label: 'text',
                text: 'Revenue increased 20% YoY.',
                prov: [{ page_no: 1, bbox: { l: 10, t: 20, r: 100, b: 40 } }],
              },
            ],
            pictures: [
              {
                self_ref: '#/pictures/0',
                image: { uri: `data:image/png;base64,${pngBase64}`, mimetype: 'image/png' },
                prov: [{ page_no: 2 }],
              },
            ],
            tables: [
              {
                self_ref: '#/tables/0',
                prov: [{ page_no: 2 }],
                data: {
                  num_rows: 2,
                  num_cols: 2,
                  table_cells: [
                    { text: 'Quarter', start_row_offset_idx: 0, start_col_offset_idx: 0 },
                    { text: 'Growth', start_row_offset_idx: 0, start_col_offset_idx: 1 },
                    { text: 'Q1', start_row_offset_idx: 1, start_col_offset_idx: 0 },
                    { text: '20%', start_row_offset_idx: 1, start_col_offset_idx: 1 },
                  ],
                },
              },
            ],
          },
        },
      });
    });

    const parsed = await parseWithDocling({
      bytes: new Uint8Array([1, 2, 3]),
      filename: 'report.pdf',
      mimeType: 'application/pdf',
      parserUrl: docling.url,
    });

    expect(seenFormats).toEqual(['json']);
    expect(imageExportMode).toBe('embedded');
    expect(includeImages).toBe('true');
    expect(parsed.markdown).toContain('# Quarterly Report');
    expect(parsed.markdown).toContain('Revenue increased 20% YoY.');
    expect(parsed.markdown).toContain('![image-1.png](images/image-1.png)');
    expect(parsed.markdown).toContain('| Q1 | 20% |');
    expect(parsed.images).toHaveLength(1);
    expect(parsed.images[0]?.name).toBe('image-1.png');
    expect(parsed.images[0]?.page).toBe(2);
    expect(parsed.pageMap.map((p) => p.page)).toEqual([1, 2]);
    expect(parsed.blocks[0]?.heading).toBe('Quarterly Report');
    expect(parsed.blocks[0]?.locator.bbox).toEqual({ l: 10, t: 20, r: 100, b: 40 });
    expect(parsed.blocks[1]?.kind).toBe('table');
  });

  test('still anchors legacy md_content responses with placeholder and embedded data-URI images', async () => {
    const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]).toString('base64');
    const docling = startDoclingServer(() =>
      Response.json({
        status: 'success',
        document: {
          md_content: `# Title\n\nIntro **bold** text.\n\n![img](data:image/png;base64,${pngBase64})\n\n<!-- image -->`,
          json_content: {
            body: { children: [{ $ref: '#/texts/0' }, { $ref: '#/pictures/0' }] },
            texts: [{ self_ref: '#/texts/0', label: 'text', text: 'Intro bold text.', prov: [{ page_no: 3 }] }],
            tables: [],
            pictures: [
              {
                self_ref: '#/pictures/0',
                image: { uri: `data:image/png;base64,${pngBase64}`, mimetype: 'image/png' },
                prov: [{ page_no: 3 }],
              },
            ],
          },
        },
      }),
    );

    const parsed = await parseWithDocling({
      bytes: new Uint8Array([1]),
      filename: 'legacy.pdf',
      mimeType: 'application/pdf',
      parserUrl: docling.url,
    });

    expect(parsed.markdown).toContain('![image-1.png](images/image-1.png)');
    expect(parsed.markdown).not.toContain('data:image/png');
    expect(parsed.pageMap).toHaveLength(1);
    expect(parsed.pageMap[0]?.page).toBe(3);
  });

  test('serializes concurrent parseWithDocling calls by default, supports limit=2, and handles abort while waiting', async () => {
    const cfg = loadConfig({
      NODE_ENV: 'test',
      REDIS_URL: 'redis://127.0.0.1:6379',
      DATABASE_URL: 'postgres://agentport:agentport@127.0.0.1:5432/agentport',
      APP_SECRET_KEY: Buffer.alloc(32, 1).toString('base64url'),
    });
    expect(cfg.DOCLING_MAX_CONCURRENT).toBe(1);

    let inFlight = 0;
    let maxInFlight = 0;
    const docling = startDoclingServer(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Bun.sleep(40);
      inFlight -= 1;
      return Response.json({
        status: 'success',
        document: {
          json_content: {
            body: { children: [{ $ref: '#/texts/0' }] },
            texts: [{ self_ref: '#/texts/0', label: 'text', text: 'ok', prov: [{ page_no: 1 }] }],
            tables: [],
            pictures: [],
          },
        },
      });
    });

    configureDoclingConcurrency(1);
    const abortWaiting = new AbortController();
    const p1 = parseWithDocling({
      bytes: new Uint8Array([1]),
      filename: 'a.pdf',
      mimeType: 'application/pdf',
      parserUrl: docling.url,
    });
    const pAborted = parseWithDocling({
      bytes: new Uint8Array([2]),
      filename: 'b.pdf',
      mimeType: 'application/pdf',
      parserUrl: docling.url,
      signal: abortWaiting.signal,
    });
    const p3 = parseWithDocling({
      bytes: new Uint8Array([3]),
      filename: 'c.pdf',
      mimeType: 'application/pdf',
      parserUrl: docling.url,
    });
    setTimeout(() => abortWaiting.abort(), 10);

    const [r1, r2, r3] = await Promise.allSettled([p1, pAborted, p3]);
    expect(r1.status).toBe('fulfilled');
    expect(r2.status).toBe('rejected');
    expect((r2 as PromiseRejectedResult).reason).toBeInstanceOf(KnowledgeParseError);
    expect(((r2 as PromiseRejectedResult).reason as KnowledgeParseError).code).toBe('aborted');
    expect(r3.status).toBe('fulfilled');
    expect(maxInFlight).toBe(1);

    inFlight = 0;
    maxInFlight = 0;
    configureDoclingConcurrency(2);
    await Promise.all([
      parseWithDocling({
        bytes: new Uint8Array([1]),
        filename: 'd.pdf',
        mimeType: 'application/pdf',
        parserUrl: docling.url,
      }),
      parseWithDocling({
        bytes: new Uint8Array([2]),
        filename: 'e.pdf',
        mimeType: 'application/pdf',
        parserUrl: docling.url,
      }),
      parseWithDocling({
        bytes: new Uint8Array([3]),
        filename: 'f.pdf',
        mimeType: 'application/pdf',
        parserUrl: docling.url,
      }),
    ]);
    expect(maxInFlight).toBe(2);
  });
});
