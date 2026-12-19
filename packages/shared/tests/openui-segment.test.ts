/// <reference types="bun" />
import { describe, expect, test } from 'bun:test';

import { OPENUI_PROMPT_OPTIONS, OPENUI_TAGGED_RULES, selectOpenUiRules } from '../src/openui/index.js';
import {
  hasOpenUiSegment,
  isSafeOpenUrl,
  openUiActionPartSchema,
  openUiStateEnvelopeSchema,
  openUiToolResultSchema,
  segmentOpenUi,
} from '../src/openui/segment.js';

describe('segmentOpenUi & hasOpenUiSegment', () => {
  test('returns empty array for empty input and preserves whitespace or plain markdown', () => {
    expect(segmentOpenUi('')).toEqual([]);
    expect(hasOpenUiSegment('')).toBe(false);

    const ws = '   \n\t\n  ';
    expect(segmentOpenUi(ws)).toEqual([{ kind: 'markdown', text: ws }]);
    expect(hasOpenUiSegment(ws)).toBe(false);

    const plain = '# Heading\n\nParagraph with `inline openui-lang` and **bold**.';
    expect(segmentOpenUi(plain)).toEqual([{ kind: 'markdown', text: plain }]);
    expect(hasOpenUiSegment(plain)).toBe(false);
  });

  test('extracts single openui-lang or openui fenced block and preserves surrounding markdown', () => {
    const input = [
      'Intro paragraph.',
      '',
      '```openui-lang',
      'root = Card(title: "Summary")',
      '```',
      '',
      'Closing note.',
    ].join('\n');

    expect(segmentOpenUi(input)).toEqual([
      { kind: 'markdown', text: 'Intro paragraph.\n\n' },
      { kind: 'openui', text: 'root = Card(title: "Summary")', blockKey: 's0' },
      { kind: 'markdown', text: '\nClosing note.' },
    ]);
    expect(hasOpenUiSegment(input)).toBe(true);

    const shortTag = '```  openui  \nroot = Text("hi")\n```';
    expect(segmentOpenUi(shortTag)).toEqual([{ kind: 'openui', text: 'root = Text("hi")', blockKey: 's0' }]);
  });

  test('preserves CRLF line endings outside and inside openui blocks', () => {
    const crlf = 'Before\r\n```openui-lang\r\na = 1\r\nb = 2\r\n```\r\nAfter';
    expect(segmentOpenUi(crlf)).toEqual([
      { kind: 'markdown', text: 'Before\r\n' },
      { kind: 'openui', text: 'a = 1\r\nb = 2', blockKey: 's0' },
      { kind: 'markdown', text: 'After' },
    ]);
  });

  test('assigns sequential blockKeys across multiple and adjacent openui blocks', () => {
    const input = [
      '```openui-lang',
      'first = Text("1")',
      '```',
      '```openui',
      'second = Text("2")',
      '```',
      'Between',
      '```openui-lang',
      '```',
    ].join('\n');

    expect(segmentOpenUi(input)).toEqual([
      { kind: 'openui', text: 'first = Text("1")', blockKey: 's0' },
      { kind: 'openui', text: 'second = Text("2")', blockKey: 's1' },
      { kind: 'markdown', text: 'Between\n' },
      { kind: 'openui', text: '', blockKey: 's2' },
    ]);
  });

  test('handles unclosed streaming openui fences cleanly', () => {
    const partial = 'Generating UI:\n```openui-lang\nroot = Card(\n  title: "Loading"';
    expect(segmentOpenUi(partial)).toEqual([
      { kind: 'markdown', text: 'Generating UI:\n' },
      { kind: 'openui', text: 'root = Card(\n  title: "Loading"', blockKey: 's0' },
    ]);
    expect(hasOpenUiSegment(partial)).toBe(true);

    const unclosedOther = '```ts\nconst ex = "```openui-lang\\nroot = X()\\n```";';
    expect(segmentOpenUi(unclosedOther)).toEqual([{ kind: 'markdown', text: unclosedOther }]);
    expect(hasOpenUiSegment(unclosedOther)).toBe(false);
  });

  test('does not treat openui-lang examples nested inside other language or tilde fences as openui', () => {
    const mdDoc = [
      'Example:',
      '````markdown',
      '```openui-lang',
      'root = Card()',
      '```',
      '````',
      '~~~openui-lang',
      'tilde = Card()',
      '~~~',
      '```ts',
      'const a = 1;',
      '```',
    ].join('\n');

    expect(segmentOpenUi(mdDoc)).toEqual([{ kind: 'markdown', text: mdDoc }]);
    expect(hasOpenUiSegment(mdDoc)).toBe(false);
  });

  test('supports longer outer fences, quoted triple backticks, and CommonMark fence rules', () => {
    const nestedBackticks = [
      '````openui-lang',
      'code = "```"',
      "escaped = '\\'```'",
      '# comment with "unclosed quote',
      '// another comment with "quote',
      '```',
      '````',
      'Tail',
    ].join('\n');

    expect(segmentOpenUi(nestedBackticks)).toEqual([
      {
        kind: 'openui',
        text: [
          'code = "```"',
          "escaped = '\\'```'",
          '# comment with "unclosed quote',
          '// another comment with "quote',
          '```',
        ].join('\n'),
        blockKey: 's0',
      },
      { kind: 'markdown', text: 'Tail' },
    ]);

    const indentedThree = '   ```openui-lang\nroot = Badge("ok")\n   ```';
    expect(segmentOpenUi(indentedThree)).toEqual([{ kind: 'openui', text: 'root = Badge("ok")', blockKey: 's0' }]);

    const indentedFour = '    ```openui-lang\nroot = Badge("no")\n    ```';
    expect(segmentOpenUi(indentedFour)).toEqual([{ kind: 'markdown', text: indentedFour }]);

    const backtickInInfo = '```openui-lang`extra\nroot = Badge("no")\n```';
    expect(segmentOpenUi(backtickInInfo)).toEqual([{ kind: 'markdown', text: backtickInInfo }]);
  });
});

describe('openui URL and envelope schemas', () => {
  test('isSafeOpenUrl allows only http and https URLs', () => {
    expect(isSafeOpenUrl('https://example.com/path?a=1')).toBe(true);
    expect(isSafeOpenUrl('http://localhost:3000')).toBe(true);
    expect(isSafeOpenUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeOpenUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isSafeOpenUrl('file:///etc/passwd')).toBe(false);
    expect(isSafeOpenUrl('/relative/path')).toBe(false);
    expect(isSafeOpenUrl('')).toBe(false);
  });

  test('validates openui action, state envelope, and tool result discriminated variants', () => {
    const parsedAction = openUiActionPartSchema.safeParse({
      type: 'openui_action',
      params: { itemId: 'item_1', page: 2 },
      context: { step: 1 },
      formState: { name: 'Alice' },
      formName: 'signup',
    });
    expect(parsedAction.success).toBe(true);
    if (parsedAction.success) {
      expect(parsedAction.data.params).toEqual({ itemId: 'item_1', page: 2 });
      expect(parsedAction.data.context).toEqual({ step: 1 });
    }
    expect(openUiActionPartSchema.safeParse({ type: 'openui_action', params: 'bad' }).success).toBe(false);
    expect(openUiActionPartSchema.safeParse({ type: 'other' }).success).toBe(false);

    expect(openUiStateEnvelopeSchema.safeParse({ version: 1, blocks: { s0: { open: true } } }).success).toBe(true);
    expect(openUiStateEnvelopeSchema.safeParse({ version: 2, blocks: {} }).success).toBe(false);

    expect(openUiToolResultSchema.safeParse({ status: 'ok', data: { count: 3 } }).success).toBe(true);
    expect(openUiToolResultSchema.safeParse({ status: 'error', error: 'timeout' }).success).toBe(true);
    expect(openUiToolResultSchema.safeParse({ status: 'approval_required', approvalId: 'apr_1' }).success).toBe(true);
    expect(openUiToolResultSchema.safeParse({ status: 'error' }).success).toBe(false);
  });

  test('tags upstream prompt rules cleanly and filters by inlineMode/hasTools without substring matching', () => {
    const standalone = OPENUI_TAGGED_RULES.filter((r) => r.scope === 'standalone_only');
    const noTools = OPENUI_TAGGED_RULES.filter((r) => r.scope === 'no_tools_only');
    expect(standalone).toHaveLength(1);
    expect(noTools).toHaveLength(1);

    const total = OPENUI_PROMPT_OPTIONS.additionalRules.length;
    expect(selectOpenUiRules({ inlineMode: false, hasTools: false })).toHaveLength(total);
    expect(selectOpenUiRules({ inlineMode: true, hasTools: false })).toHaveLength(total - 1);
    expect(selectOpenUiRules({ inlineMode: true, hasTools: true })).toHaveLength(total - 2);
    expect(selectOpenUiRules({ inlineMode: true, hasTools: true })).not.toContain(standalone[0]!.text);
    expect(selectOpenUiRules({ inlineMode: true, hasTools: true })).not.toContain(noTools[0]!.text);
  });
});
