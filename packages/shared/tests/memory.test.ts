/// <reference types="bun" />
import { describe, expect, test } from 'bun:test';

import {
  diffAgentMemorySnapshots,
  INDEX_FILE_NAME,
  isValidMemoryFileName,
  MEMORY_FILE_NAME_INVALID_MESSAGE,
  MEMORY_FILE_NAME_MAX_LENGTH,
  MEMORY_SUBDIR_SEGMENT_PATTERN,
  memoryFileNameSchema,
  memoryIndexContentAfter,
  memoryIndexLinksFile,
} from '../src/memory.js';

describe('memory file name validation', () => {
  test('accepts root, flat, and 1 to 4 nested subdirectories', () => {
    const valid = ['MEMORY.md', 'notes.md', 'topics/deploy.md', 'team.ops/2026_notes/run-book.md', 'a/b/c/d/note.md'];
    for (const name of valid) {
      expect(isValidMemoryFileName(name)).toBe(true);
      expect(memoryFileNameSchema.safeParse(name).success).toBe(true);
    }
  });

  test('enforces total max length boundary of 160 chars', () => {
    const seg39 = 'a'.repeat(39);
    const stemLen = MEMORY_FILE_NAME_MAX_LENGTH - (39 + 1) * 3 - 3;
    const exact160 = `${seg39}/${seg39}/${seg39}/${'b'.repeat(stemLen)}.md`;
    expect(exact160.length).toBe(MEMORY_FILE_NAME_MAX_LENGTH);
    expect(isValidMemoryFileName(exact160)).toBe(true);

    const over160 = `${seg39}/${seg39}/${seg39}/${'b'.repeat(stemLen + 1)}.md`;
    expect(over160.length).toBe(MEMORY_FILE_NAME_MAX_LENGTH + 1);
    expect(isValidMemoryFileName(over160)).toBe(false);
  });

  test('rejects 5+ nested subdirectories, traversal, hidden segments, slashes, and non-md extensions', () => {
    const invalid = [
      '',
      'a/b/c/d/e/note.md',
      '../a.md',
      'a/../b.md',
      './a.md',
      '/a.md',
      'a/b/',
      '.hidden/a.md',
      'a/.hidden.md',
      '.memory-journal/log.md',
      'a//b.md',
      'a\\b.md',
      'notes.txt',
      'MEMORY',
      '-bad.md',
      'a/_bad.md',
    ];
    for (const name of invalid) {
      expect(isValidMemoryFileName(name)).toBe(false);
      const parsed = memoryFileNameSchema.safeParse(name);
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.message).toBe(MEMORY_FILE_NAME_INVALID_MESSAGE);
      }
    }
  });
});

describe('memory index linking with nested paths', () => {
  test('detects links to nested paths with or without leading dot-slash', () => {
    expect(memoryIndexLinksFile('- [Deploy](topics/deploy.md)\n', 'topics/deploy.md')).toBe(true);
    expect(memoryIndexLinksFile('- [Deploy](./topics/deploy.md)\n', 'topics/deploy.md')).toBe(true);
    expect(memoryIndexLinksFile('- [Deploy](topics/deploy.md "Prod notes")\n', 'topics/deploy.md')).toBe(true);
    expect(memoryIndexLinksFile('![Diagram](topics/deploy.md)\n', 'topics/deploy.md')).toBe(false);
    expect(memoryIndexLinksFile('- [Deploy v2](topics/deploy-v2.md)\n', 'topics/deploy.md')).toBe(false);
  });

  test('appends nested path link only when missing and content is non-null', () => {
    expect(memoryIndexContentAfter('topics/deploy.md', 'steps', null)).toBe('- [topics/deploy.md](topics/deploy.md)\n');
    expect(memoryIndexContentAfter('topics/deploy.md', 'steps', '# Memory')).toBe(
      '# Memory\n- [topics/deploy.md](topics/deploy.md)\n',
    );
    const alreadyLinked = '# Memory\n- [Deploy](./topics/deploy.md)\n';
    expect(memoryIndexContentAfter('topics/deploy.md', 'steps', alreadyLinked)).toBe(alreadyLinked);
    expect(memoryIndexContentAfter('topics/deploy.md', null, '# Memory\n')).toBe('# Memory\n');
  });
});

describe('diffAgentMemorySnapshots', () => {
  test('returns empty array when snapshots are identical', () => {
    const snap = new Map([
      [INDEX_FILE_NAME, '# Index\n'],
      ['topics/deploy.md', 'deploy steps'],
    ]);
    expect(diffAgentMemorySnapshots(snap, new Map(snap))).toEqual([]);
  });

  test('emits sorted topic diffs with preserved beforeIndex before MEMORY.md', () => {
    const before = new Map([
      [INDEX_FILE_NAME, 'old index'],
      ['zeta.md', 'to delete'],
      ['notes.md', 'v1'],
      ['unchanged.md', 'same'],
      ['.hidden.md', 'ignored before'],
      ['../escape.md', 'ignored traversal'],
    ]);
    const after = new Map([
      [INDEX_FILE_NAME, 'new index'],
      ['alpha/guide.md', 'added'],
      ['notes.md', 'v2'],
      ['unchanged.md', 'same'],
      ['.memory-journal/state.md', 'ignored hidden dir'],
      ['notes.txt', 'ignored non-md'],
    ]);

    const entries = diffAgentMemorySnapshots(before, after);
    expect(entries).toEqual([
      {
        name: 'alpha/guide.md',
        before: { content: null, globs: null, index: { content: 'old index' } },
        after: { content: 'added', globs: null, index: { content: 'old index' } },
      },
      {
        name: 'notes.md',
        before: { content: 'v1', globs: null, index: { content: 'old index' } },
        after: { content: 'v2', globs: null, index: { content: 'old index' } },
      },
      {
        name: 'zeta.md',
        before: { content: 'to delete', globs: null, index: { content: 'old index' } },
        after: { content: null, globs: null, index: { content: 'old index' } },
      },
      {
        name: INDEX_FILE_NAME,
        before: { content: 'old index', globs: null, index: null },
        after: { content: 'new index', globs: null, index: null },
      },
    ]);
  });

  test('handles absent beforeIndex and MEMORY.md-only changes', () => {
    const onlyTopic = diffAgentMemorySnapshots(new Map(), new Map([['topics/setup.md', 'init']]));
    expect(onlyTopic).toEqual([
      {
        name: 'topics/setup.md',
        before: { content: null, globs: null, index: { content: null } },
        after: { content: 'init', globs: null, index: { content: null } },
      },
    ]);

    const onlyIndex = diffAgentMemorySnapshots(
      new Map([[INDEX_FILE_NAME, 'before']]),
      new Map([[INDEX_FILE_NAME, 'after']]),
    );
    expect(onlyIndex).toEqual([
      {
        name: INDEX_FILE_NAME,
        before: { content: 'before', globs: null, index: null },
        after: { content: 'after', globs: null, index: null },
      },
    ]);
  });

  test('ignores oversized or unreadable topic files and MEMORY.md listed in skipped', () => {
    expect(MEMORY_SUBDIR_SEGMENT_PATTERN.test('topics')).toBe(true);
    expect(MEMORY_SUBDIR_SEGMENT_PATTERN.test('.hidden')).toBe(false);

    const before = new Map([
      [INDEX_FILE_NAME, 'before index'],
      ['topics/oversized.md', 'before big'],
      ['topics/edited.md', 'v1'],
    ]);
    const after = new Map([
      ['topics/edited.md', 'v2'],
      ['topics/new.md', 'created'],
    ]);

    const skippedTopicOnly = diffAgentMemorySnapshots(before, after, new Set(['topics/oversized.md']));
    expect(skippedTopicOnly).toEqual([
      {
        name: 'topics/edited.md',
        before: { content: 'v1', globs: null, index: { content: 'before index' } },
        after: { content: 'v2', globs: null, index: { content: 'before index' } },
      },
      {
        name: 'topics/new.md',
        before: { content: null, globs: null, index: { content: 'before index' } },
        after: { content: 'created', globs: null, index: { content: 'before index' } },
      },
      {
        name: INDEX_FILE_NAME,
        before: { content: 'before index', globs: null, index: null },
        after: { content: null, globs: null, index: null },
      },
    ]);

    const skippedBoth = diffAgentMemorySnapshots(before, after, new Set(['topics/oversized.md', INDEX_FILE_NAME]));
    expect(skippedBoth).toEqual([
      {
        name: 'topics/edited.md',
        before: { content: 'v1', globs: null, index: { content: 'before index' } },
        after: { content: 'v2', globs: null, index: { content: 'before index' } },
      },
      {
        name: 'topics/new.md',
        before: { content: null, globs: null, index: { content: 'before index' } },
        after: { content: 'created', globs: null, index: { content: 'before index' } },
      },
    ]);
  });
});
