import { describe, expect, it } from 'bun:test';

import { computeLineDiff, diffStats, foldDiffLines } from '../src/components/line-diff.js';

describe('line-diff algorithm', () => {
  it('handles identical and empty inputs', () => {
    expect(computeLineDiff('', '')).toEqual([]);
    const same = computeLineDiff('a\nb\nc', 'a\nb\nc');
    expect(diffStats(same)).toEqual({ added: 0, removed: 0, unchanged: 3 });
    expect(foldDiffLines(same)).toEqual([{ kind: 'fold', id: 'fold-0', lines: same }]);
  });

  it('handles pure addition and pure deletion', () => {
    const added = computeLineDiff('', 'line1\nline2');
    expect(added).toEqual([
      { kind: 'add', text: 'line1', oldLine: null, newLine: 1 },
      { kind: 'add', text: 'line2', oldLine: null, newLine: 2 },
    ]);
    expect(diffStats(added)).toEqual({ added: 2, removed: 0, unchanged: 0 });

    const removed = computeLineDiff('old1\nold2', '');
    expect(removed).toEqual([
      { kind: 'remove', text: 'old1', oldLine: 1, newLine: null },
      { kind: 'remove', text: 'old2', oldLine: 2, newLine: null },
    ]);
    expect(diffStats(removed)).toEqual({ added: 0, removed: 2, unchanged: 0 });
  });

  it('computes minimal LCS line edits with accurate line numbers and CRLF normalization', () => {
    const before = 'header\r\nkeep1\r\nold-mid\r\nkeep2\r\nfooter';
    const after = 'header\nkeep1\nnew-mid-1\nnew-mid-2\nkeep2\nfooter';
    const diff = computeLineDiff(before, after);

    expect(diff).toEqual([
      { kind: 'context', text: 'header', oldLine: 1, newLine: 1 },
      { kind: 'context', text: 'keep1', oldLine: 2, newLine: 2 },
      { kind: 'remove', text: 'old-mid', oldLine: 3, newLine: null },
      { kind: 'add', text: 'new-mid-1', oldLine: null, newLine: 3 },
      { kind: 'add', text: 'new-mid-2', oldLine: null, newLine: 4 },
      { kind: 'context', text: 'keep2', oldLine: 4, newLine: 5 },
      { kind: 'context', text: 'footer', oldLine: 5, newLine: 6 },
    ]);
    expect(diffStats(diff)).toEqual({ added: 2, removed: 1, unchanged: 4 });
  });

  it('folds long unchanged context runs while preserving surrounding context lines', () => {
    const beforeLines = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`);
    const afterLines = [...beforeLines];
    afterLines[10] = 'line-11-modified';

    const diff = computeLineDiff(beforeLines.join('\n'), afterLines.join('\n'));
    const blocks = foldDiffLines(diff, 2);

    expect(blocks.map((b) => b.kind)).toEqual(['fold', 'lines', 'fold']);
    expect(blocks[0]?.lines.length).toBe(8);
    expect(blocks[1]?.lines.map((l) => l.kind)).toEqual(['context', 'context', 'remove', 'add', 'context', 'context']);
    expect(blocks[2]?.lines.length).toBe(7);
  });

  it('does not fold tiny unchanged gaps smaller than threshold', () => {
    const before = ['a', 'b', 'c', 'd', 'e', 'f'].join('\n');
    const after = ['A', 'b', 'c', 'd', 'e', 'F'].join('\n');
    const diff = computeLineDiff(before, after);
    // With context=1, middle unchanged lines are only 2 lines (c, d) -> kept inline rather than folded.
    const blocks = foldDiffLines(diff, 1);
    expect(blocks.length).toBe(1);
    expect(blocks[0]?.kind).toBe('lines');
    expect(blocks[0]?.lines.length).toBe(diff.length);
  });
});
