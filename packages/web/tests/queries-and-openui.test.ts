/// <reference types="bun" />
import { describe, expect, mock, test } from 'bun:test';

import { type AgentSummary, type DataDomain, isValidMemoryFileName } from '@agentport/shared';

import type { CursorPages } from '../src/lib/queries/_factory.js';

await mock.module('virtual:orpc-routes', () => ({
  errorCodes: [],
  orpcRoutes: {},
  statusErrorCodes: {},
}));

const {
  DEFAULT_MAX_DRAIN_PAGES,
  createDrainState,
  getDrainStatus,
  queryClient,
  reconcileDrainState,
  shouldDrainNextPage,
} = await import('../src/lib/queries/client.js');
const { conversationInfiniteQuery } = await import('../src/lib/queries/preload.js');
const { cachedSegmentOpenUi } = await import('../src/lib/chat-state.js');
const { VIRTUALIZE_THRESHOLD } = await import('../src/components/data-table-virtual.js');
const { toMd } = await import('../src/components/memory/memory-panel.js');
const { disposeCodeHighlighter } = await import('../src/components/code-highlighter.js');
const {
  buildScopedDeleteParams,
  matchesAgentBrowseFilters,
  patchAgentSummary,
  prependAgentToBrowsePages,
  useDeleteAgentMemoryFile,
  useDeleteAgentRule,
  useWriteAgentMemoryFile,
  useWriteAgentRule,
} = await import('../src/lib/queries/agents.js');
const { isAuthAgentBackfill, mergeReconciledHistoryPrefix } = await import('../src/lib/use-chat-stream.js');
const { previewVirtualServer } = await import('../src/pages/agents/agent-workspace-preview.js');
const { agentFormSchema, buildCatalog, configDrainFlags, configKeys, emptyInput, limitSpecsFor } =
  await import('../src/pages/agents/shared.js');
const {
  belongsTo,
  deepEqual,
  filterVisibleDiagnostics,
  isHydrationSnapshot,
  mergeHydratedWithDefaults,
  resolveEffectiveProgram,
} = await import('../src/openui/renderer.js');

const baseAgent: AgentSummary = {
  id: 'agent_1',
  name: 'Alpha Agent',
  description: 'Helpful specialist',
  enabled: true,
  isDefault: false,
  createdBy: 'usr_1',
  ownerBusinessId: 'biz_1',
  role: '专家',
  slug: 'alpha-agent',
  parentId: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  serverIds: [],
  skillIds: [],
  tags: ['finance', 'ops'],
  isFavorite: false,
  visibility: 'private',
};

describe('shouldDrainNextPage', () => {
  test('allows draining while pagesFetched is strictly below default ceiling', () => {
    expect(DEFAULT_MAX_DRAIN_PAGES).toBe(10);
    expect(
      shouldDrainNextPage({
        enabled: true,
        hasNextPage: true,
        isFetchingNextPage: false,
        isFetchNextPageError: false,
        pagesFetched: 0,
      }),
    ).toBe(true);
    expect(
      shouldDrainNextPage({
        enabled: true,
        hasNextPage: true,
        isFetchingNextPage: false,
        isFetchNextPageError: false,
        pagesFetched: 9,
      }),
    ).toBe(true);
  });

  test('stops draining once pagesFetched reaches default or custom maxPages ceiling', () => {
    expect(
      shouldDrainNextPage({
        enabled: true,
        hasNextPage: true,
        isFetchingNextPage: false,
        isFetchNextPageError: false,
        pagesFetched: 10,
      }),
    ).toBe(false);
    expect(
      shouldDrainNextPage({
        enabled: true,
        hasNextPage: true,
        isFetchingNextPage: false,
        isFetchNextPageError: false,
        pagesFetched: 3,
        maxPages: 3,
      }),
    ).toBe(false);
    expect(
      shouldDrainNextPage({
        enabled: true,
        hasNextPage: true,
        isFetchingNextPage: false,
        isFetchNextPageError: false,
        pagesFetched: 0,
        maxPages: 0,
      }),
    ).toBe(false);
  });

  test('respects disabled, fetching, error, and exhausted flags', () => {
    const base = {
      enabled: true,
      hasNextPage: true,
      isFetchingNextPage: false,
      isFetchNextPageError: false,
      pagesFetched: 1,
    };
    expect(shouldDrainNextPage({ ...base, enabled: false })).toBe(false);
    expect(shouldDrainNextPage({ ...base, hasNextPage: false })).toBe(false);
    expect(shouldDrainNextPage({ ...base, isFetchingNextPage: true })).toBe(false);
    expect(shouldDrainNextPage({ ...base, isFetchNextPageError: true })).toBe(false);
  });

  test('transitions draining -> capped -> reset on resetKey and enabled changes', () => {
    const initial = createDrainState(true, 'filter-a');
    expect(initial).toEqual({ count: 0, epoch: 0, prevEnabled: true, prevResetKey: 'filter-a' });

    const unchanged = reconcileDrainState({ ...initial, count: 9 }, true, 'filter-a');
    expect(unchanged.reset).toBe(false);
    expect(unchanged.nextState.count).toBe(9);
    expect(
      getDrainStatus({
        enabled: true,
        hasNextPage: true,
        isFetchNextPageError: false,
        pagesFetched: unchanged.nextState.count,
      }),
    ).toEqual({ capped: false, draining: true });

    expect(
      getDrainStatus({
        enabled: true,
        hasNextPage: true,
        isFetchNextPageError: false,
        pagesFetched: DEFAULT_MAX_DRAIN_PAGES,
      }),
    ).toEqual({ capped: true, draining: false });

    expect(
      getDrainStatus({
        enabled: true,
        hasNextPage: false,
        isFetchNextPageError: false,
        pagesFetched: DEFAULT_MAX_DRAIN_PAGES,
      }),
    ).toEqual({ capped: false, draining: false });

    expect(
      getDrainStatus({
        enabled: true,
        hasNextPage: true,
        isFetchNextPageError: true,
        pagesFetched: DEFAULT_MAX_DRAIN_PAGES,
      }),
    ).toEqual({ capped: false, draining: false });

    const afterFilterChange = reconcileDrainState({ ...initial, count: DEFAULT_MAX_DRAIN_PAGES }, true, 'filter-b');
    expect(afterFilterChange.reset).toBe(true);
    expect(afterFilterChange.nextState).toEqual({
      count: 0,
      epoch: 1,
      prevEnabled: true,
      prevResetKey: 'filter-b',
    });
    expect(
      getDrainStatus({
        enabled: true,
        hasNextPage: true,
        isFetchNextPageError: false,
        pagesFetched: afterFilterChange.nextState.count,
      }),
    ).toEqual({ capped: false, draining: true });

    const afterDisable = reconcileDrainState({ ...afterFilterChange.nextState, count: 4 }, false, 'filter-b');
    expect(afterDisable.reset).toBe(true);
    expect(afterDisable.nextState).toEqual({
      count: 0,
      epoch: 2,
      prevEnabled: false,
      prevResetKey: 'filter-b',
    });
    expect(
      getDrainStatus({
        enabled: false,
        hasNextPage: true,
        isFetchNextPageError: false,
        pagesFetched: afterDisable.nextState.count,
      }),
    ).toEqual({ capped: false, draining: false });

    const afterReenable = reconcileDrainState(afterDisable.nextState, true, 'filter-b');
    expect(afterReenable.reset).toBe(true);
    expect(afterReenable.nextState).toEqual({
      count: 0,
      epoch: 3,
      prevEnabled: true,
      prevResetKey: 'filter-b',
    });
  });
});

describe('agent query cache helpers and Wave 3 before params', () => {
  test('patchAgentSummary updates matching agent and strips effort from summary shape', () => {
    const updated = patchAgentSummary(baseAgent, 'agent_1', { name: 'Renamed', effort: null });
    expect(updated.name).toBe('Renamed');
    expect('effort' in updated).toBe(false);
    expect(patchAgentSummary(baseAgent, 'agent_other', { name: 'Ignored' })).toBe(baseAgent);
  });

  test('prependAgentToBrowsePages inserts new duplicate only into matching browse caches without duplicating', () => {
    const pages: CursorPages<AgentSummary> = {
      pages: [{ items: [baseAgent], nextCursor: null }],
      pageParams: [undefined],
    };
    const dup: AgentSummary = {
      ...baseAgent,
      id: 'agent_2',
      name: 'Alpha Copy',
      slug: 'alpha-copy',
      isFavorite: false,
    };

    const active = prependAgentToBrowsePages(pages, dup, { status: 'active' });
    expect(active?.pages[0]?.items.map((x) => x.id)).toEqual(['agent_2', 'agent_1']);

    const deduped = prependAgentToBrowsePages(active, dup, { status: 'active' });
    expect(deduped?.pages[0]?.items.map((x) => x.id)).toEqual(['agent_2', 'agent_1']);

    expect(prependAgentToBrowsePages(pages, dup, { status: 'archived' })).toBe(pages);
    expect(prependAgentToBrowsePages(pages, dup, { favorite: 'true' })).toBe(pages);
    expect(prependAgentToBrowsePages(pages, dup, { tag: 'legal' })).toBe(pages);
    expect(matchesAgentBrowseFilters(dup, { q: 'copy', tag: 'finance' })).toBe(true);
    expect(matchesAgentBrowseFilters(dup, { q: 'missing' })).toBe(false);
  });

  test('buildScopedDeleteParams supports query-based memory names and slug-based rule deletes', () => {
    expect(buildScopedDeleteParams('agent_1', 'name', { name: 'MEMORY.md' })).toEqual({
      params: { id: 'agent_1' },
      query: { name: 'MEMORY.md' },
    });
    expect(buildScopedDeleteParams('agent_1', 'name', { name: 'topics/deploy.md', before: 'prev content' })).toEqual({
      params: { id: 'agent_1' },
      query: { name: 'topics/deploy.md' },
      body: { before: 'prev content' },
    });
    expect(buildScopedDeleteParams('agent_1', 'slug', { slug: 'no-console', before: null })).toEqual({
      params: { id: 'agent_1', slug: 'no-console' },
      body: { before: null },
    });

    type WriteMemoryVar = Parameters<ReturnType<typeof useWriteAgentMemoryFile>['mutateAsync']>[0];
    type DeleteMemoryVar = Parameters<ReturnType<typeof useDeleteAgentMemoryFile>['mutateAsync']>[0];
    type WriteRuleVar = Parameters<ReturnType<typeof useWriteAgentRule>['mutateAsync']>[0];
    type DeleteRuleVar = Parameters<ReturnType<typeof useDeleteAgentRule>['mutateAsync']>[0];

    const writeMemSample: WriteMemoryVar = { name: 'topics/deploy.md', content: 'x', before: 'old' };
    const deleteMemSample: DeleteMemoryVar = { name: 'topics/deploy.md', before: null };
    const writeRuleSample: WriteRuleVar = { slug: 'no-console', content: 'x', globs: '', before: null };
    const deleteRuleSample: DeleteRuleVar = { slug: 'no-console', before: 'old' };
    expect([writeMemSample.before, deleteMemSample, writeRuleSample.before, deleteRuleSample]).toHaveLength(4);
  });
});

describe('chat stream pure helpers', () => {
  test('isAuthAgentBackfill keeps stream open only when auth backfills null agentId for hydrated conversation', () => {
    expect(
      isAuthAgentBackfill({
        prevAgentId: null,
        nextAgentId: 'agent_1',
        conversationId: 'conv_1',
        hydratedConversationId: 'conv_1',
        historyConversationId: 'conv_1',
        historyAgentId: 'agent_1',
      }),
    ).toBe(true);
    expect(
      isAuthAgentBackfill({
        prevAgentId: 'agent_1',
        nextAgentId: 'agent_2',
        conversationId: 'conv_1',
        hydratedConversationId: 'conv_1',
        historyConversationId: 'conv_1',
        historyAgentId: 'agent_2',
      }),
    ).toBe(false);
    expect(
      isAuthAgentBackfill({
        prevAgentId: null,
        nextAgentId: 'agent_2',
        conversationId: 'conv_1',
        hydratedConversationId: 'conv_1',
        historyConversationId: 'conv_1',
        historyAgentId: 'agent_1',
      }),
    ).toBe(false);
  });

  test('mergeReconciledHistoryPrefix deduplicates and updates count when boundary matches', () => {
    const prev = {
      conversationId: 'conv_1',
      boundaryId: 'm_1',
      messages: [
        {
          id: 'm_1',
          conversationId: 'conv_1',
          runId: 'run_1',
          role: 'user' as const,
          content: [{ type: 'text' as const, text: 'hi' }],
          uiFormat: 'markdown' as const,
          uiProgram: null,
          uiState: null,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      count: 1,
    };
    const next = mergeReconciledHistoryPrefix(
      prev,
      'conv_1',
      'run_2',
      [
        {
          id: 'm_2',
          conversationId: 'conv_1',
          runId: 'run_2',
          role: 'assistant' as const,
          content: [{ type: 'text' as const, text: 'hello' }],
          uiFormat: 'markdown' as const,
          uiProgram: null,
          uiState: null,
          createdAt: '2026-01-01T00:00:01.000Z',
        },
      ],
      [
        { kind: 'user', text: 'hi' },
        { kind: 'text', text: 'hello' },
      ],
      1,
    );
    expect(next?.boundaryId).toBe('m_2');
    expect(next?.count).toBe(2);
    expect(next?.messages.map((m) => m.id)).toEqual(['m_1', 'm_2']);
  });
});

describe('OpenUI pure state and merge helpers', () => {
  test('deepEqual handles nested objects, arrays, and undefined vs missing keys', () => {
    expect(deepEqual({ a: 1, b: [2, { c: 3 }] }, { a: 1, b: [2, { c: 3 }] })).toBe(true);
    expect(deepEqual({ a: 1, b: undefined }, { a: 1 })).toBe(true);
    expect(deepEqual({ a: 1 }, { a: 1, b: undefined })).toBe(true);
    expect(deepEqual({ a: 1 }, { a: 2 })).toBe(false);
    expect(deepEqual([1, 2], [1, 2, 3])).toBe(false);
  });

  test('mergeHydratedWithDefaults lets hydrated values win nested and top-level without dropping defaults', () => {
    expect(mergeHydratedWithDefaults(undefined, {})).toBeUndefined();
    expect(mergeHydratedWithDefaults(undefined, { $mode: 'a' })).toEqual({ $mode: 'a' });
    expect(
      mergeHydratedWithDefaults(
        { formA: { city: 'Shanghai' }, $tab: 'overview' },
        { formA: { city: 'Beijing', days: 3 }, $tab: 'raw', formB: { ok: true } },
      ),
    ).toEqual({
      formA: { city: 'Shanghai', days: 3 },
      $tab: 'overview',
      formB: { ok: true },
    });
  });

  test('isHydrationSnapshot distinguishes hydration defaults from user edits', () => {
    const defaults = { f: { slider: { value: [10], componentType: 'Slider' } } };
    const hydrated = { f: { count: 2 } };
    const declared = { $step: 1 };

    expect(
      isHydrationSnapshot(
        { $step: 1, f: { slider: { value: [10], componentType: 'Slider' }, count: 2 } },
        hydrated,
        declared,
        defaults,
        false,
      ),
    ).toBe(true);
    expect(isHydrationSnapshot({ $step: 2, f: { count: 2 } }, hydrated, declared, defaults, true)).toBe(false);
  });

  test('belongsTo and filterVisibleDiagnostics isolate identity and non-blocking diagnostics', () => {
    expect(
      belongsTo(
        { conversationId: 'c1', messageId: undefined, blockKey: 's0' },
        { conversationId: 'c1', messageId: 'm1', blockKey: 's0' },
      ),
    ).toBe(true);
    expect(
      belongsTo(
        { conversationId: 'c1', messageId: 'm1', blockKey: 's0' },
        { conversationId: 'c2', messageId: 'm1', blockKey: 's0' },
      ),
    ).toBe(false);

    const visible = filterVisibleDiagnostics([
      { source: 'parser', code: 'unknown-component', message: 'warn', severity: 'warning' },
      { source: 'query', code: 'tool-error', message: 'query fail' },
      { source: 'mutation', code: 'tool-error', message: '需要批准：tool_x' },
      { source: 'runtime', code: 'runtime-error', message: 'real failure' },
    ]);
    expect(visible).toEqual([{ source: 'runtime', code: 'runtime-error', message: 'real failure' }]);
  });

  test('resolveEffectiveProgram merges partial streaming patch onto previousProgram and caches repeat calls', () => {
    const prev = 'root = Card([h, b])\nh = CardHeader("Old")\nb = TextContent("Body")';
    const patch = 'h = CardHeader("New")';
    const merged = resolveEffectiveProgram(patch, prev, true);
    expect(merged).toContain('CardHeader("New")');
    expect(merged).toContain('TextContent("Body")');
    expect(resolveEffectiveProgram(patch, prev, true)).toBe(merged);
    expect(resolveEffectiveProgram(patch, prev, false)).toBe(patch);
    // Unbalanced root statement during streaming still falls back to merging previousProgram safely.
    const partialRoot = 'root = Card([h, b])\nh = CardHeader("Half';
    expect(resolveEffectiveProgram(partialRoot, prev, true)).toContain('TextContent("Body")');
  });

  test('P0 perf budgets: streaming segment bypass, query gcTime/maxPages, virtual threshold, highlighter dispose', () => {
    const sample = 'Hello\n```openui-lang\nroot = Card([t])\nt = TextContent("a")\n```';
    const uncachedA = cachedSegmentOpenUi(sample, false);
    const uncachedB = cachedSegmentOpenUi(sample, false);
    expect(uncachedA).toEqual(uncachedB);
    expect(uncachedA).not.toBe(uncachedB);

    const cachedA = cachedSegmentOpenUi(sample, true);
    const cachedB = cachedSegmentOpenUi(sample, true);
    expect(cachedA).toBe(cachedB);

    expect(queryClient.getDefaultOptions().queries?.gcTime).toBe(90_000);
    const convOpts = conversationInfiniteQuery('conv_1');
    expect(convOpts.maxPages).toBe(6);
    expect(convOpts.gcTime).toBe(60_000);
    expect(VIRTUALIZE_THRESHOLD).toBe(30);
    expect(() => disposeCodeHighlighter()).not.toThrow();
  });
});

describe('memory panel toMd normalization', () => {
  test('normalizes nested paths, leading dot-slash, whitespace, and preserves traversal rejection', () => {
    expect(toMd('topics/deploy')).toBe('topics/deploy.md');
    expect(toMd('topics/deploy.md')).toBe('topics/deploy.md');
    expect(toMd('./topics/deploy')).toBe('topics/deploy.md');
    expect(toMd('./topics/deploy.md')).toBe('topics/deploy.md');
    expect(toMd(' ./ ')).toBe('.md');
    expect(isValidMemoryFileName(toMd(' ./ '))).toBe(false);
    expect(toMd('../escape')).toBe('../escape.md');
    expect(isValidMemoryFileName(toMd('../escape'))).toBe(false);
  });
});

describe('agent data-domain binding catalog & workspace preview', () => {
  test('matches data-domain options strictly by dataDomainId and preserves kind on preview virtual servers', () => {
    const dd: DataDomain = {
      id: 'dd_01',
      slug: 'orders',
      name: '订单域',
      description: '',
      datasource: 'postgres',
      maskedConnection: {},
      queryApprovalMode: 'off',
      onlineVersionId: 'ver_01',
      createdBy: 'usr_1',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const options = {
      servers: [
        { id: 'srv_dd_custom', name: 'custom-orders-mcp', kind: 'data_domain', dataDomainId: 'dd_01' },
        { id: 'srv_dd_prefix_only', name: 'dd-orders', kind: 'data_domain', dataDomainId: null },
      ],
      skills: [],
      plugins: [],
      runtimeEnvironments: [],
    };
    const cat = buildCatalog({
      can: { srv: false, kb: false, dd: true, sk: false, pl: false, rt: false },
      options,
      servers: undefined,
      kbs: undefined,
      dds: [dd],
      skills: undefined,
      plugins: undefined,
      runtimes: undefined,
      agents: [],
      subDetails: [],
      subAgentIds: [],
    });
    expect(cat.ddOpts).toEqual([
      {
        id: 'srv_dd_custom',
        serverName: 'custom-orders-mcp',
        label: '订单域',
        hint: 'orders · postgres',
        badge: { label: '已上线', tone: 'success' },
      },
      {
        id: 'srv_dd_prefix_only',
        serverName: 'dd-orders',
        label: 'dd-orders',
        hint: 'data_domain',
        badge: undefined,
      },
    ]);
    expect(
      configDrainFlags({
        needCap: false,
        needCapOrPreview: true,
        isSubAgent: false,
        perms: { srv: false, dd: true, sk: false, pl: false, rt: false },
        need: { srv: false, dd: true, sk: false, pl: false, rt: false },
        activated: new Set(),
        serverIds: ['srv_dd_custom'],
        skillIds: [],
        subAgentIds: [],
        pluginIds: [],
        servers: undefined,
        kbs: undefined,
        dds: [],
        skills: undefined,
        plugins: undefined,
        options,
        agents: [],
        subDetails: [],
        cat,
      }).dataDomains,
    ).toBe(true);
    expect(previewVirtualServer('custom-orders-mcp', 'srv_dd_custom', 'data_domain')).toMatchObject({
      name: 'custom-orders-mcp',
      kind: 'data_domain',
    });
  });

  test('agent form limits omit legacy monthly budget fields managed in governance', () => {
    expect(Object.keys(agentFormSchema.shape)).not.toContain('monthlyBudgetUsd');
    expect(Object.keys(agentFormSchema.shape)).not.toContain('budgetAlertRatio');
    expect(Object.keys(emptyInput)).not.toContain('monthlyBudgetUsd');
    expect(Object.keys(emptyInput)).not.toContain('budgetAlertRatio');
    expect(configKeys).not.toContain('monthlyBudgetUsd' as never);
    expect(configKeys).not.toContain('budgetAlertRatio' as never);
    expect(limitSpecsFor(false).map((s) => s[0])).toEqual(['maxTurns', 'maxBudgetUsd', 'timeoutMs']);
    expect(limitSpecsFor(true).map((s) => s[0])).toEqual(['maxTurns', 'maxBudgetUsd', 'timeoutMs']);
  });
});
