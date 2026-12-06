import { describe, expect, it } from 'bun:test';

import { chunkBlocks, chunkDocument, lineAtOffset, markdownBlocks, splitLines } from '../src/knowledge-chunking.js';

describe('knowledge chunking splitLong reuse', () => {
  it('computes identical line numbers and offsets across multiple long blocks, CRLF and surrogate pairs', () => {
    const p1 = 'alpha '.repeat(45) + '🚀'.repeat(10);
    const p2 = 'beta '.repeat(50) + 'gamma';
    const p3 = 'delta '.repeat(45) + 'end';
    const markdown = ['# Section One', '', p1, '', '| a | b |', '| - | - |', '| 1 | 2 |', '', p2, '', p3].join('\r\n');

    const { offsets } = splitLines(markdown);
    const blocks = markdownBlocks(markdown, (line, startOffset = 0, endOffset) => ({
      line,
      startOffset,
      ...(endOffset !== undefined ? { endOffset } : {}),
    }));

    const fromDoc = chunkDocument({ markdown, blocks, images: [], pageMap: [] }, { chunkSize: 60, chunkOverlap: 10 });
    const fromBlocks = chunkBlocks(blocks, markdown, { chunkSize: 200, chunkOverlap: 20 });

    const longChunks = fromDoc.filter((c) => typeof c.locator.charStart === 'number');
    expect(longChunks.length).toBeGreaterThan(4);
    for (const chunk of longChunks) {
      const s = chunk.locator.startOffset as number;
      const e = chunk.locator.endOffset as number;
      expect(typeof s).toBe('number');
      expect(typeof e).toBe('number');
      expect(chunk.locator.line).toBe(lineAtOffset(offsets, s));
      expect(markdown.slice(s, e + 1)).toContain(chunk.content.slice(0, 8));
      expect(Array.from(chunk.content).every((ch) => ch.codePointAt(0) !== undefined)).toBe(true);
    }

    const blockLongChunks = fromBlocks.filter((c) => typeof c.locator.charStart === 'number');
    expect(blockLongChunks.length).toBeGreaterThanOrEqual(3);
    for (const chunk of blockLongChunks) {
      const s = chunk.locator.startOffset as number;
      expect(chunk.locator.line).toBe(lineAtOffset(offsets, s));
    }
  });

  it('chunks documents with many long blocks in linear time without re-scanning full markdown', () => {
    const longPara = 'word '.repeat(80).trim();
    const sections = Array.from(
      { length: 120 },
      (_, i) => `## Heading ${i}\n\n${longPara}\n\n| k | v |\n| - | - |\n| ${i} | ok |`,
    );
    const markdown = sections.join('\n\n');
    const blocks = markdownBlocks(markdown, (line, startOffset = 0, endOffset) => ({
      line,
      startOffset,
      ...(endOffset !== undefined ? { endOffset } : {}),
    }));

    const t0 = performance.now();
    const chunks = chunkBlocks(blocks, markdown, { chunkSize: 200, chunkOverlap: 20 });
    const elapsedMs = performance.now() - t0;

    expect(chunks.length).toBeGreaterThan(300);
    expect(elapsedMs).toBeLessThan(250);
  });
});
