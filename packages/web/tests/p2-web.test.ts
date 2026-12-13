/// <reference types="bun" />
import { afterEach, describe, expect, mock, test } from 'bun:test';

import type { ThemeRegistration } from 'shiki/core';
import type { HighlightResult } from 'streamdown';

import type { HighlightWorkerRequest } from '../src/components/code-highlighter-langs.js';
import type { CodeHighlighterWorkerLike } from '../src/components/code-highlighter.js';
import { buildCliListenCommand, buildCliLoginCommand } from '../src/lib/cli-commands.js';
import { formatCronRunTime, getNextCronRuns, parseCronExpression } from '../src/lib/cron-preview.js';

await mock.module('virtual:orpc-routes', () => ({
  errorCodes: [],
  orpcRoutes: {},
  statusErrorCodes: {},
}));

const { createCodeHighlighter, disposeCodeHighlighter } = await import('../src/components/code-highlighter.js');
const {
  applyMention,
  buildMentionOptions,
  CHANNEL_CONFIRM_ALL_THRESHOLD,
  hasMentionAllToken,
  matchesMentionAllQuery,
  MENTION_ALL_ID,
  shouldConfirmMentionAll,
} = await import('../src/lib/channel-state.js');

const TEST_THEME: ThemeRegistration = {
  name: 'test-light',
  type: 'light',
  colors: { 'editor.background': '#ffffff', 'editor.foreground': '#111111' },
  tokenColors: [{ scope: ['keyword'], settings: { foreground: '#222222' } }],
};

describe('cron-preview', () => {
  test('computes next 3 runs for every N minutes in UTC', () => {
    const from = new Date('2026-06-15T10:07:30.000Z');
    const runs = getNextCronRuns('*/15 * * * *', 3, { from, timeZone: 'UTC' });
    expect(runs?.map((d) => d.toISOString())).toEqual([
      '2026-06-15T10:15:00.000Z',
      '2026-06-15T10:30:00.000Z',
      '2026-06-15T10:45:00.000Z',
    ]);
  });

  test('computes next 3 runs for specific hours across days', () => {
    const from = new Date('2026-06-15T09:30:00.000Z');
    const runs = getNextCronRuns('30 9,18 * * *', 3, { from, timeZone: 'UTC' });
    expect(runs?.map((d) => d.toISOString())).toEqual([
      '2026-06-15T18:30:00.000Z',
      '2026-06-16T09:30:00.000Z',
      '2026-06-16T18:30:00.000Z',
    ]);
  });

  test('computes next 3 weekday runs skipping weekend', () => {
    // 2026-06-12 is Friday
    const from = new Date('2026-06-12T08:00:00.000Z');
    const runs = getNextCronRuns('0 9 * * 1-5', 3, { from, timeZone: 'UTC' });
    expect(runs?.map((d) => d.toISOString())).toEqual([
      '2026-06-12T09:00:00.000Z',
      '2026-06-15T09:00:00.000Z',
      '2026-06-16T09:00:00.000Z',
    ]);
  });

  test('supports Sunday=7, timezone conversion, and local time calculation', () => {
    const parsed = parseCronExpression('0 9 * * 7');
    expect(parsed?.daysOfWeek.has(0)).toBe(true);

    // 2026-06-15 00:30 UTC = 2026-06-15 08:30 Asia/Shanghai
    const from = new Date('2026-06-15T00:30:00.000Z');
    const shanghaiRuns = getNextCronRuns('0 9 * * *', 3, { from, timeZone: 'Asia/Shanghai' });
    expect(shanghaiRuns?.map((d) => d.toISOString())).toEqual([
      '2026-06-15T01:00:00.000Z',
      '2026-06-16T01:00:00.000Z',
      '2026-06-17T01:00:00.000Z',
    ]);

    const localRuns = getNextCronRuns('*/10 * * * *', 3, { from });
    expect(localRuns).toHaveLength(3);
    expect(localRuns![1]!.getTime() - localRuns![0]!.getTime()).toBe(10 * 60_000);
    expect(formatCronRunTime(shanghaiRuns![0]!, 'Asia/Shanghai')).toContain('09:00');
  });

  test('rejects invalid cron expressions and impossible dates', () => {
    expect(getNextCronRuns('')).toBeNull();
    expect(getNextCronRuns('* * *')).toBeNull();
    expect(getNextCronRuns('60 * * * *')).toBeNull();
    expect(getNextCronRuns('0 25 * * *')).toBeNull();
    expect(getNextCronRuns('*/0 * * * *')).toBeNull();
    expect(getNextCronRuns('0 9 * * *', 3, { timeZone: 'Invalid/Timezone' })).toBeNull();
    expect(getNextCronRuns('0 0 31 2 *', 3, { from: new Date('2026-01-01T00:00:00Z'), timeZone: 'UTC' })).toEqual([]);
  });
});

describe('code-highlighter worker & lifecycle', () => {
  afterEach(() => {
    disposeCodeHighlighter();
  });

  test('falls back seamlessly to main thread in Bun/SSR without browser window', async () => {
    const plugin = createCodeHighlighter({ themes: [TEST_THEME, TEST_THEME] });
    const result = await new Promise<HighlightResult>((resolve) => {
      const immediate = plugin.highlight(
        { code: 'const x = 1;', language: 'ts', themes: [TEST_THEME, TEST_THEME] },
        resolve,
      );
      if (immediate && immediate.tokens[0] && immediate.tokens[0].length > 1) resolve(immediate);
    });
    expect(result.tokens.length).toBe(1);
    expect(result.tokens[0]?.map((t) => t.content).join('')).toBe('const x = 1;');

    // Second call hits LRU cache synchronously
    const cached = plugin.highlight({ code: 'const x = 1;', language: 'ts', themes: [TEST_THEME, TEST_THEME] });
    expect(cached).toEqual(result);
  });

  test('offloads highlight & preload to Worker and terminates it on disposeCodeHighlighter', async () => {
    const posted: HighlightWorkerRequest[] = [];
    let terminated = 0;
    let messageHandler: ((event: { data: unknown }) => void) | undefined;

    const fakeWorker: CodeHighlighterWorkerLike = {
      postMessage(msg) {
        posted.push(msg);
        if (msg.type === 'highlight') {
          queueMicrotask(() => {
            messageHandler?.({
              data: {
                id: msg.id,
                ok: true,
                result: {
                  bg: '#ffffff',
                  fg: '#111111',
                  tokens: [[{ content: msg.code, color: '#222222', bgColor: '#ffffff', htmlStyle: {}, offset: 0 }]],
                },
              },
            });
          });
        }
      },
      addEventListener(type, listener) {
        if (type === 'message') messageHandler = listener as (event: { data: unknown }) => void;
      },
      terminate() {
        terminated += 1;
      },
    };

    const plugin = createCodeHighlighter({ themes: [TEST_THEME, TEST_THEME], createWorker: () => fakeWorker });
    plugin.highlight({ code: 'let a', language: 'ts', themes: [TEST_THEME, TEST_THEME], isIncomplete: true });
    expect(posted[0]?.type).toBe('preload');

    const highlighted = await new Promise<HighlightResult>((resolve) => {
      plugin.highlight({ code: 'const y = 2;', language: 'ts', themes: [TEST_THEME, TEST_THEME] }, resolve);
    });
    expect(posted.some((m) => m.type === 'highlight' && m.code === 'const y = 2;')).toBe(true);
    expect(highlighted.tokens[0]?.[0]?.color).toBe('#222222');

    disposeCodeHighlighter();
    expect(terminated).toBe(1);
  });

  test('falls back to main thread when Worker times out or errors', async () => {
    let errorHandler: ((event: unknown) => void) | undefined;
    let terminated = 0;

    const hangingWorker: CodeHighlighterWorkerLike = {
      postMessage() {
        // intentionally never replies to trigger timeout fallback
      },
      addEventListener(type, listener) {
        if (type === 'error') errorHandler = listener as (event: unknown) => void;
      },
      terminate() {
        terminated += 1;
      },
    };

    const plugin = createCodeHighlighter({
      themes: [TEST_THEME, TEST_THEME],
      createWorker: () => hangingWorker,
      workerTimeoutMs: 20,
    });
    const timedOutResult = await new Promise<HighlightResult>((resolve) => {
      plugin.highlight({ code: 'const z = 3;', language: 'ts', themes: [TEST_THEME, TEST_THEME] }, resolve);
    });
    expect(timedOutResult.tokens[0]?.map((t) => t.content).join('')).toBe('const z = 3;');

    errorHandler?.(new Error('worker crashed'));
    expect(terminated).toBe(1);
  });
});

describe('channel @all mention matching', () => {
  const bound = [
    { agentId: 'ag_1', name: '财务专家', autoWakeOnAll: true },
    { agentId: 'ag_2', name: '法务专家', autoWakeOnAll: true },
    { agentId: 'ag_3', name: '设计专家', autoWakeOnAll: false },
  ];

  test('detects standalone @all tokens without false positives', () => {
    expect(hasMentionAllToken('@all 请同步进度')).toBe(true);
    expect(hasMentionAllToken('各位 @ALL 来看一下')).toBe(true);
    expect(hasMentionAllToken('请看 @all，谢谢')).toBe(true);
    expect(hasMentionAllToken('联系 user@all.com')).toBe(false);
    expect(hasMentionAllToken('@alligator')).toBe(false);
    expect(hasMentionAllToken('普通消息')).toBe(false);
  });

  test('prepends @all option at top of mention menu when query matches and autoWake experts exist', () => {
    expect(matchesMentionAllQuery('')).toBe(true);
    expect(matchesMentionAllQuery('al')).toBe(true);
    expect(matchesMentionAllQuery('全部')).toBe(true);
    expect(matchesMentionAllQuery('财务')).toBe(false);

    const allOpts = buildMentionOptions(bound, '');
    expect(allOpts[0]?.agentId).toBe(MENTION_ALL_ID);
    expect(allOpts[0]?.name).toContain('@all（全部已绑定专家');
    expect(allOpts).toHaveLength(4);

    const filteredOpts = buildMentionOptions(bound, '财务');
    expect(filteredOpts).toEqual([{ agentId: 'ag_1', name: '财务专家' }]);

    const noAutoWake = buildMentionOptions([{ agentId: 'ag_3', name: '设计专家', autoWakeOnAll: false }], 'all');
    expect(noAutoWake).toEqual([]);
  });

  test('applies @all mention and enforces >3 confirmation threshold', () => {
    expect(applyMention('请 @al', 5, 'all')).toEqual({ text: '请 @all ', caret: 7 });
    expect(CHANNEL_CONFIRM_ALL_THRESHOLD).toBe(3);
    expect(shouldConfirmMentionAll(2)).toBe(false);
    expect(shouldConfirmMentionAll(3)).toBe(false);
    expect(shouldConfirmMentionAll(4)).toBe(true);
  });
});

describe('CLI command builders', () => {
  test('generates login and listen commands with normalized origin', () => {
    expect(buildCliLoginCommand('https://pace.example.com/')).toBe(
      'agentport login --url https://pace.example.com --token <atk_...>',
    );
    expect(buildCliListenCommand('https://pace.example.com/')).toBe(
      'agentport listen --url https://pace.example.com --forward-to http://localhost:3000/webhook',
    );
    expect(
      buildCliListenCommand('https://pace.example.com', {
        forwardTo: 'http://localhost:4000/hooks',
        events: ['run.completed', 'run.failed'],
      }),
    ).toBe(
      'agentport listen --url https://pace.example.com --forward-to http://localhost:4000/hooks --events run.completed,run.failed',
    );
    expect(buildCliLoginCommand('   ')).toBe('agentport login --url http://localhost:3000 --token <atk_...>');
  });
});
