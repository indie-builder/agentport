import { describe, expect, test } from 'bun:test';

import {
  buildParentChildChunks,
  chunkBlocks,
  chunkMarkdownWithStrategy,
  DEFAULT_PARENT_CHUNK_TOKENS,
  DEFAULT_RECURSIVE_SEPARATORS,
  estimateChunkTokens,
  KnowledgeParseError,
  markdownBlocks,
  resolveChunkStrategy,
} from '../src/index.js';

describe('knowledge chunking strategies & parent-child control', () => {
  test('estimateChunkTokens handles empty, CJK, English, and mixed content', () => {
    expect(estimateChunkTokens('')).toBe(0);
    expect(estimateChunkTokens('   \n\t  ')).toBe(0);
    expect(estimateChunkTokens('知识库分块测试')).toBe(7);
    expect(estimateChunkTokens('hello world test')).toBe(4);
    expect(estimateChunkTokens('中文 abcdefgh')).toBeGreaterThan(2);
  });

  test('resolveChunkStrategy detects >=2 headings for auto and ignores headings inside code fences', () => {
    expect(resolveChunkStrategy('plain text', 'heading')).toBe('heading');
    expect(resolveChunkStrategy('plain text', 'heuristic')).toBe('heuristic');
    expect(resolveChunkStrategy('plain text', 'recursive')).toBe('recursive');

    expect(resolveChunkStrategy('Just a paragraph without headings.', 'auto')).toBe('heuristic');
    expect(resolveChunkStrategy('# Single Heading\n\nBody text.', 'auto')).toBe('heuristic');
    expect(resolveChunkStrategy('# Heading 1\n\nBody 1\n\n## Heading 2\n\nBody 2', 'auto')).toBe('heading');
    expect(resolveChunkStrategy('Title One\n=========\n\nBody\n\nTitle Two\n---------\n\nBody', 'auto')).toBe(
      'heading',
    );

    const fenced = [
      'Intro paragraph.',
      '```bash',
      '# comment 1',
      '## comment 2',
      'echo hi',
      '```',
      '~~~python',
      '# another comment',
      '~~~',
    ].join('\n');
    expect(resolveChunkStrategy(fenced, 'auto')).toBe('heuristic');
  });

  test('heading strategy isolates Markdown heading sections and preserves atomic code & tables', () => {
    const md = [
      '# 1. 安装',
      '运行 bun install 完成依赖安装。',
      '',
      '## 1.1 配置',
      '| Key | Value |',
      '| --- | --- |',
      '| PORT | 3000 |',
      '',
      '```ts',
      'const x = 1;',
      '```',
      '',
      '# 2. 运行',
      '执行 bun run dev 启动服务。',
    ].join('\n');

    const res = chunkMarkdownWithStrategy(md, {
      strategy: 'heading',
      chunkSize: 400,
      chunkOverlap: 40,
      parentChildEnabled: false,
    });
    expect(res.strategyUsed).toBe('heading');
    expect(res.stats.parentCount).toBe(0);
    expect(res.chunks.every((c) => c.indexRole === 'leaf' && c.parentOrdinal === null)).toBe(true);
    expect(res.chunks.map((c) => c.heading)).toEqual([
      '1. 安装',
      '1. 安装 > 1.1 配置',
      '1. 安装 > 1.1 配置',
      '2. 运行',
    ]);
    expect(res.chunks.find((c) => c.kind === 'table')?.content).toContain('| PORT | 3000 |');
    expect(res.chunks.find((c) => c.kind === 'code')?.content).toContain('const x = 1;');
  });

  test('heuristic strategy splits long paragraphs at sentence boundaries while preserving code fences & tables', () => {
    const sentences = [
      '第一段详细介绍了知识库检索的核心架构与索引管线设计。',
      '第二句话说明了向量召回与关键词全文检索的混合排序逻辑。',
      '第三句话阐述了父子分块如何在保持召回精度的同时保留上下文。',
      'Fourth sentence describes how reranking improves top-k precision cleanly. ',
      'Fifth sentence ensures sentence boundary splitting avoids mid-word cuts.',
    ].join('');
    const md = [
      sentences,
      '',
      '```sql',
      'SELECT id, content FROM knowledge_chunks WHERE enabled = true;',
      '```',
      '',
      '| ColA | ColB |',
      '| ---- | ---- |',
      '| v1   | v2   |',
    ].join('\n');

    const res = chunkMarkdownWithStrategy(md, {
      strategy: 'heuristic',
      chunkSize: 90,
      chunkOverlap: 15,
      parentChildEnabled: false,
    });
    expect(res.strategyUsed).toBe('heuristic');
    const textChunks = res.chunks.filter((c) => c.kind === 'text');
    expect(textChunks.length).toBeGreaterThanOrEqual(2);
    expect(textChunks[0]!.content.endsWith('。') || textChunks[0]!.content.endsWith('. ')).toBe(true);
    expect(res.chunks.some((c) => c.kind === 'code' && c.content.includes('SELECT id'))).toBe(true);
    expect(res.chunks.some((c) => c.kind === 'table' && c.content.includes('| v1'))).toBe(true);
  });

  test('recursive strategy splits hierarchically with default & custom separators and handles surrogate pairs', () => {
    expect(DEFAULT_RECURSIVE_SEPARATORS).toEqual(['\n\n', '\n', '。', '. ', ' ']);
    const customMd = 'Alpha section one content---Beta section two content---Gamma section three content';
    const custom = chunkMarkdownWithStrategy(customMd, {
      strategy: 'recursive',
      separators: ['---', ' '],
      chunkSize: 32,
      chunkOverlap: 0,
      parentChildEnabled: false,
    });
    expect(custom.strategyUsed).toBe('recursive');
    expect(custom.chunks.map((c) => c.content)).toEqual([
      'Alpha section one content',
      'Beta section two content',
      'Gamma section three content',
    ]);

    const chineseSentences = '第一句内容足够长用于触发递归切分。第二句内容同样足够长用于验证边界保留。第三句收尾。';
    const bySentence = chunkMarkdownWithStrategy(chineseSentences, {
      strategy: 'recursive',
      chunkSize: 22,
      chunkOverlap: 0,
      parentChildEnabled: false,
    });
    expect(bySentence.chunks.map((c) => c.content)).toEqual([
      '第一句内容足够长用于触发递归切分。',
      '第二句内容同样足够长用于验证边界保留。',
      '第三句收尾。',
    ]);

    const emojiRun = '😀'.repeat(20);
    const sliced = chunkMarkdownWithStrategy(emojiRun, {
      strategy: 'recursive',
      separators: ['---'],
      chunkSize: 11,
      chunkOverlap: 2,
      parentChildEnabled: false,
    });
    expect(sliced.chunks.length).toBeGreaterThan(2);
    for (const c of sliced.chunks) {
      expect(Array.from(c.content).every((ch) => ch === '😀')).toBe(true);
    }
  });

  test('parentChildEnabled toggles parent wrappers and bounds parent size by parentChunkTokens', () => {
    expect(DEFAULT_PARENT_CHUNK_TOKENS).toBe(2048);
    const para = (n: number) => `段落 ${n}：` + '这是一段用于测试父子分块边界的文本内容。'.repeat(5);
    const md = ['# 章节 A', para(1), '', para(2), '', para(3), '', para(4), '', '# 章节 B', '简短单块。'].join('\n');

    const withParents = chunkMarkdownWithStrategy(md, {
      strategy: 'auto',
      chunkSize: 120,
      chunkOverlap: 0,
      parentChildEnabled: true,
      parentChunkTokens: 260,
    });
    expect(withParents.strategyUsed).toBe('heading');
    expect(withParents.stats.parentCount).toBeGreaterThanOrEqual(2);
    expect(withParents.stats.totalChunks).toBe(withParents.stats.leafCount);
    expect(withParents.stats.totalChunks).toBeGreaterThanOrEqual(5);
    expect(withParents.stats.avgTokens).toBeGreaterThan(0);
    expect(withParents.stats.minTokens).toBeLessThanOrEqual(withParents.stats.avgTokens);
    expect(withParents.stats.maxTokens).toBeGreaterThanOrEqual(withParents.stats.avgTokens);

    const byOrd = new Map(withParents.chunks.map((c) => [c.ordinal, c]));
    for (const [idx, chunk] of withParents.chunks.entries()) {
      expect(chunk.ordinal).toBe(idx);
      if (chunk.indexRole === 'parent') {
        expect(chunk.parentOrdinal).toBeNull();
        expect(chunk.content.length).toBeLessThanOrEqual(260);
      } else if (chunk.parentOrdinal !== null) {
        const parent = byOrd.get(chunk.parentOrdinal);
        expect(parent?.indexRole).toBe('parent');
        expect(parent?.content).toContain(chunk.content);
      }
    }
    const sectionB = withParents.chunks.filter((c) => c.heading === '章节 B');
    expect(sectionB).toHaveLength(1);
    expect(sectionB[0]!.indexRole).toBe('leaf');
    expect(sectionB[0]!.parentOrdinal).toBeNull();

    const withoutParents = chunkMarkdownWithStrategy(md, {
      strategy: 'auto',
      chunkSize: 120,
      chunkOverlap: 0,
      parentChildEnabled: false,
    });
    expect(withoutParents.stats.parentCount).toBe(0);
    expect(withoutParents.chunks.every((c) => c.indexRole === 'leaf' && c.parentOrdinal === null)).toBe(true);
    expect(withoutParents.stats.totalChunks).toBe(withParents.stats.totalChunks);
  });

  test('chunkBlocks supports strategy option, empty input, and invalid args throw KnowledgeParseError', () => {
    const empty = chunkMarkdownWithStrategy('   \n  ');
    expect(empty.chunks).toEqual([]);
    expect(empty.stats).toEqual({
      totalChunks: 0,
      leafCount: 0,
      parentCount: 0,
      avgChars: 0,
      minChars: 0,
      maxChars: 0,
      avgTokens: 0,
      minTokens: 0,
      maxTokens: 0,
    });

    expect(() => chunkMarkdownWithStrategy('abc', { chunkSize: 0 })).toThrow(KnowledgeParseError);
    expect(() => chunkMarkdownWithStrategy('abc', { chunkSize: 200, chunkOverlap: 200 })).toThrow(KnowledgeParseError);

    const md = 'One|||Two|||Three';
    const blocks = markdownBlocks(md, (line) => ({ line }));
    const rec = chunkBlocks(blocks, md, {
      chunkSize: 200,
      chunkOverlap: 0,
      strategy: 'recursive',
      separators: ['|||'],
    });
    expect(rec).toHaveLength(1);
    expect(buildParentChildChunks(rec, { parentChildEnabled: true })).toHaveLength(1);
  });
});
