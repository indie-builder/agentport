import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createBrowserHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  api,
  type EvalCase,
  type EvalComparison,
  type EvalResult,
  type EvalRun,
  type EvalRunDetail,
  type EvalRunPage,
} from '../src/lib/api.js';
import { shortId } from '../src/lib/format.js';
import { EvalPage } from '../src/pages/eval/index.js';
import { evalSearchSchema } from '../src/routes/-search.js';

vi.mock('../src/lib/toast.js', () => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

let root: Root;
let client: QueryClient;
let container: HTMLDivElement;
let history: ReturnType<typeof createBrowserHistory>;

const testCase: EvalCase = {
  id: 'case-a',
  agentId: 'agent-a',
  name: 'Original case',
  prompt: 'Original prompt',
  expectation: '',
  judgeMode: 'contains',
  expectedTools: null,
  forbiddenTools: null,
  createdBy: 'u_admin',
  createdAt: '2026-10-22T00:00:00Z',
};

function makeRun(id: string, overrides: Partial<EvalRun> = {}): EvalRun {
  return {
    id,
    agentId: 'agent-a',
    status: 'succeeded',
    total: 3,
    passed: 2,
    error: null,
    createdAt: '2026-10-22T00:00:00Z',
    finishedAt: '2026-10-22T00:01:00Z',
    ...overrides,
  };
}

function makeResult(name: string, output = 'output'): EvalResult {
  return {
    caseId: `case-${name}`,
    name,
    prompt: 'Prompt',
    expectation: '',
    passed: true,
    output,
    judgeReason: null,
    runId: null,
  };
}

function makeDetail(run: EvalRun, results: EvalResult[]): EvalRunDetail {
  return { evalRun: run, results };
}

type RunsQuery = { agentId?: string; cursor?: string; limit?: number };

type MountOptions = {
  url?: string;
  runs?: EvalRunPage | ((query: RunsQuery) => Promise<EvalRunPage>);
  openDialog?: boolean;
  testCase?: EvalCase;
  cases?: EvalCase[];
};

async function mount(editing = false, options: MountOptions = {}) {
  const currentCase = options.testCase ?? testCase;
  const caseList = options.cases ?? (editing ? [currentCase] : []);
  vi.spyOn(api, 'evalCases').mockResolvedValue({
    items: caseList,
    nextCursor: null,
  });
  const evalRuns = vi.spyOn(api, 'evalRuns');
  if (typeof options.runs === 'function') {
    const runsFn = options.runs;
    evalRuns.mockImplementation((query) => runsFn(query ?? {}));
  } else {
    evalRuns.mockResolvedValue(options.runs ?? { items: [], nextCursor: null });
  }
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, refetchOnMount: false } },
  });
  for (const agent of ['agent-a', 'agent-b']) {
    client.setQueryData(['eval-cases', agent, 50], {
      pages: [{ items: agent === 'agent-a' ? caseList : [], nextCursor: null }],
      pageParams: [undefined],
    });
  }
  client.setQueryData(['agents'], {
    items: [
      { id: 'agent-a', name: 'Expert A' },
      { id: 'agent-b', name: 'Expert B' },
    ],
    truncated: false,
  });
  for (const agentId of ['agent-a', 'agent-b']) {
    client.setQueryData(['agent-access', agentId], {
      agentId,
      permissionIds: ['eval.read', 'eval.manage', 'eval.execute'],
    });
  }
  const rootRoute = createRootRoute({ component: Outlet });
  const shell = createRoute({ getParentRoute: () => rootRoute, id: '_shell', component: Outlet });
  const evalRoute = createRoute({
    getParentRoute: () => shell,
    path: '/eval',
    validateSearch: evalSearchSchema,
    component: EvalPage,
  });
  const away = createRoute({
    getParentRoute: () => shell,
    path: '/away',
    component: () => createElement('h1', null, 'Destination'),
  });
  window.history.replaceState(
    null,
    '',
    options.url ??
      (options.openDialog === false ? '/eval?agent=agent-a' : '/eval?agent=agent-a&tab=cases'),
  );
  history = createBrowserHistory();
  const router = createRouter({
    routeTree: rootRoute.addChildren([shell.addChildren([evalRoute, away])]),
    history,
  });
  await act(async () => {
    await router.load();
    root.render(
      createElement(QueryClientProvider, { client }, createElement(RouterProvider, { router })),
    );
  });
  if (options.openDialog !== false) {
    await vi.waitFor(() =>
      expect(container.textContent).toContain(editing ? 'Original case' : '添加第一条评估用例'),
    );
    await click(editing ? '编辑 Original case' : '新建用例');
  } else {
    await vi.waitFor(() => expect(container.textContent).toContain('评估'));
  }
  return router;
}

function runTrigger(id: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll<HTMLButtonElement>('button[data-row]')].find((element) =>
    element.getAttribute('aria-label')?.includes(shortId(id)),
  );
}

function button(label: string): HTMLButtonElement {
  const match = [...document.querySelectorAll('button')].findLast(
    (element) =>
      element.textContent?.trim() === label || element.getAttribute('aria-label') === label,
  );
  if (!match) throw new Error(`Missing button: ${label}`);
  return match;
}

async function click(label: string) {
  await act(async () => button(label).click());
}

async function actWaitFor(assert: () => void) {
  if (vi.isFakeTimers()) {
    for (let tick = 0; tick < 20; tick += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(25);
      });
      try {
        assert();
        return;
      } catch {}
    }
    assert();
    return;
  }
  await act(async () => {
    await vi.waitFor(assert, { interval: 5 });
  });
}

async function chooseOption(triggerLabel: string, optionText: string) {
  const trigger = document.querySelector<HTMLElement>(`[aria-label="${triggerLabel}"]`);
  if (!trigger) throw new Error(`Missing select: ${triggerLabel}`);
  await act(async () => trigger.click());
  await actWaitFor(() =>
    expect(
      [...document.querySelectorAll<HTMLElement>('[role="option"]')].some((option) =>
        option.textContent?.includes(optionText),
      ),
    ).toBe(true),
  );
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) =>
    item.textContent?.includes(optionText),
  );
  if (!option) throw new Error(`Missing option: ${optionText}`);
  await act(async () => option.click());
}

async function fill(id: string, value: string) {
  const input = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement;
  await act(async () => {
    const prototype =
      input instanceof HTMLInputElement
        ? HTMLInputElement.prototype
        : HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function unloadPrevented() {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

beforeEach(() => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  client?.clear();
  history?.destroy();
  container.remove();
  vi.restoreAllMocks();
});

describe('evaluation draft navigation', () => {
  it.each([false, true])(
    'keeps a dirty draft on cancelled navigation, editing=%s',
    async (editing) => {
      const router = await mount(editing);
      expect(unloadPrevented()).toBe(false);
      await fill('eval-name', 'Unsaved draft');
      expect(unloadPrevented()).toBe(true);
      let navigation: Promise<unknown> | undefined;
      await act(async () => {
        navigation = router.navigate({ href: '/away' });
      });
      expect(document.body.textContent).toContain('放弃未保存的更改？');
      expect(router.state.location.pathname).toBe('/eval');
      await click('取消');
      expect(router.state.location.pathname).toBe('/eval');
      expect((document.getElementById('eval-name') as HTMLInputElement).value).toBe(
        'Unsaved draft',
      );
      await act(async () => {
        navigation = router.navigate({ href: '/away' });
      });
      await click('放弃并离开');
      await act(async () => {
        await navigation;
      });
      expect(container.textContent).toBe('Destination');
      expect(unloadPrevented()).toBe(false);
    },
  );

  it('allows a clean creation dialog to leave without confirmation', async () => {
    const router = await mount();
    await act(async () => {
      await router.navigate({ href: '/away' });
    });
    expect(container.textContent).toBe('Destination');
  });

  it('prevents leaving while a clean update is saving', async () => {
    let finish!: (value: EvalCase) => void;
    vi.spyOn(api, 'updateEvalCase').mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const router = await mount(true);
    await click('保存');
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    expect(button('保存中…').disabled).toBe(true);
    expect(unloadPrevented()).toBe(true);
    await act(async () => {
      void router.navigate({ href: '/away' });
    });
    expect(document.body.textContent).toContain('正在保存，请等待请求完成。');
    expect(button('放弃并离开').disabled).toBe(true);
    await click('放弃并离开');
    expect(router.state.location.pathname).toBe('/eval');
    await click('取消');
    expect(router.state.location.pathname).toBe('/eval');
    await act(async () => finish(testCase));
    await vi.waitFor(() => expect(document.getElementById('eval-name')).toBeNull());
    expect(unloadPrevented()).toBe(false);
  });

  it.each([false, true])(
    'locks fields and rejects repeat submissions while saving, editing=%s',
    async (editing) => {
      let finish!: (value: EvalCase) => void;
      const save = vi.spyOn(api, editing ? 'updateEvalCase' : 'createEvalCase').mockImplementation(
        () =>
          new Promise<EvalCase>((resolve) => {
            finish = resolve;
          }),
      );
      await mount(editing);
      if (!editing) {
        await fill('eval-name', 'New case');
        await fill('eval-prompt', 'New prompt');
      }
      await click('保存');
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      });
      for (const id of ['eval-name', 'eval-prompt', 'eval-expectation']) {
        const field = document.getElementById(id) as HTMLInputElement;
        expect(field.disabled).toBe(true);
        expect(field.closest('[data-slot="field"]')?.hasAttribute('data-disabled')).toBe(true);
      }
      expect(button('保存中…').disabled).toBe(true);
      expect(button('取消').disabled).toBe(true);
      await act(async () => {
        document
          .querySelector('form')
          ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
      expect(save).toHaveBeenCalledTimes(1);
      await act(async () => {
        finish(testCase);
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      });
      expect(document.getElementById('eval-name')).toBeNull();
    },
  );

  it('keeps a creation draft bound to its opening expert across a URL change', async () => {
    const create = vi.spyOn(api, 'createEvalCase').mockResolvedValue(testCase);
    const router = await mount();
    await fill('eval-name', 'Draft for A');
    await fill('eval-prompt', 'Prompt for A');
    await act(async () => {
      await router.navigate({ to: '/eval', search: { agent: 'agent-b' }, ignoreBlocker: true });
    });
    expect((document.getElementById('eval-name') as HTMLInputElement).value).toBe('Draft for A');
    await click('保存');
    await vi.waitFor(() =>
      expect(create).toHaveBeenCalledWith({
        agentId: 'agent-a',
        name: 'Draft for A',
        prompt: 'Prompt for A',
        expectation: '',
        judgeMode: 'contains',
      }),
    );
  });

  it('backfills tool assertions into the edit dialog', async () => {
    await mount(true, {
      testCase: {
        ...testCase,
        expectedTools: ['mcp__knowledge__search', 'Read'],
        forbiddenTools: ['Write'],
      },
    });
    expect((document.getElementById('eval-expected-tools') as HTMLTextAreaElement).value).toBe(
      'mcp__knowledge__search\nRead',
    );
    expect((document.getElementById('eval-forbidden-tools') as HTMLTextAreaElement).value).toBe(
      'Write',
    );
  });

  it('submits parsed tool assertions when creating a case', async () => {
    const create = vi.spyOn(api, 'createEvalCase').mockResolvedValue(testCase);
    await mount();
    await fill('eval-name', 'Tool case');
    await fill('eval-prompt', 'Search the knowledge base');
    await fill('eval-expected-tools', ' mcp__knowledge__search , Read\nBash,Read ');
    await fill('eval-forbidden-tools', 'Write\n\nBash');
    await click('保存');
    await vi.waitFor(() =>
      expect(create).toHaveBeenCalledWith({
        agentId: 'agent-a',
        name: 'Tool case',
        prompt: 'Search the knowledge base',
        expectation: '',
        judgeMode: 'contains',
        expectedTools: ['mcp__knowledge__search', 'Read', 'Bash'],
        forbiddenTools: ['Write', 'Bash'],
      }),
    );
  });

  it('leaves an unmodified imported tool assertion untouched when only the name changes', async () => {
    const update = vi.spyOn(api, 'updateEvalCase').mockResolvedValue(testCase);
    await mount(true, {
      testCase: { ...testCase, forbiddenTools: ['Read,Write'] },
    });
    await fill('eval-name', 'Renamed case');
    await click('保存');
    await vi.waitFor(() =>
      expect(update).toHaveBeenCalledWith(testCase.id, {
        name: 'Renamed case',
        prompt: 'Original prompt',
        expectation: '',
        judgeMode: 'contains',
      }),
    );
  });

  it('clears tool assertions by submitting empty lists while editing', async () => {
    const update = vi.spyOn(api, 'updateEvalCase').mockResolvedValue(testCase);
    await mount(true, {
      testCase: { ...testCase, expectedTools: ['Read'], forbiddenTools: ['Write'] },
    });
    await fill('eval-expected-tools', '');
    await fill('eval-forbidden-tools', '');
    await click('保存');
    await vi.waitFor(() =>
      expect(update).toHaveBeenCalledWith(testCase.id, {
        name: 'Original case',
        prompt: 'Original prompt',
        expectation: '',
        judgeMode: 'contains',
        expectedTools: [],
        forbiddenTools: [],
      }),
    );
  });

  it('rejects more than 50 expected tools before submitting', async () => {
    const create = vi.spyOn(api, 'createEvalCase');
    await mount();
    await fill('eval-name', 'Too many tools');
    await fill('eval-prompt', 'Prompt');
    await fill(
      'eval-expected-tools',
      Array.from({ length: 51 }, (_, index) => `tool-${index}`).join('\n'),
    );
    await click('保存');
    await vi.waitFor(() => {
      expect(document.getElementById('eval-expected-tools')?.getAttribute('aria-invalid')).toBe(
        'true',
      );
      expect(document.getElementById('eval-expected-tools-error')?.textContent).not.toBe('');
    });
    expect(create).not.toHaveBeenCalled();
  });
});

describe('evaluation run URL state', () => {
  const newestRun = makeRun('evalRun_newest01', { createdAt: '2026-10-22T00:00:03Z' });
  const olderRun = makeRun('evalRun_older001', { createdAt: '2026-10-22T00:00:02Z' });
  const oldestRun = makeRun('evalRun_oldest01', { createdAt: '2026-10-22T00:00:01Z' });

  function comparison(base: EvalRun, head: EvalRun): EvalComparison {
    return { baseRun: base, headRun: head, rows: [] };
  }

  it('opens a deep-linked run outside the loaded history page without paging through history', async () => {
    const deepRun = makeRun('evalRun_deep0001', { passed: 1 });
    const evalRun = vi
      .spyOn(api, 'evalRun')
      .mockResolvedValue(makeDetail(deepRun, [makeResult('Deep result'), makeResult('Second')]));

    await mount(false, {
      url: '/eval?agent=agent-a&run=evalRun_deep0001',
      runs: { items: [newestRun], nextCursor: newestRun.id },
      openDialog: false,
    });

    await actWaitFor(() => expect(container.textContent).toContain('Deep result'));
    expect(evalRun).toHaveBeenCalledWith('evalRun_deep0001');
    const evalRuns = vi.mocked(api.evalRuns);
    expect(evalRuns).toHaveBeenCalledTimes(1);
    expect(evalRuns).toHaveBeenCalledWith(
      { agentId: 'agent-a', limit: 50 },
      expect.any(AbortSignal),
    );
    const summary = container.querySelector('[data-slot="eval-run-summary"]')?.textContent ?? '';
    expect(summary).toContain('已记录 2 / 3');
    expect(summary).toContain('无记录 1');
    expect(summary).toContain('通过 1');
  });

  it('selects a history run through the URL and restores it after back navigation', async () => {
    const run = makeRun('evalRun_newest01', { passed: 1, total: 2 });
    vi.spyOn(api, 'evalRun').mockResolvedValue(makeDetail(run, [makeResult('History result')]));
    const router = await mount(false, {
      runs: { items: [run], nextCursor: null },
      openDialog: false,
    });

    await actWaitFor(() => expect(runTrigger(run.id)).not.toBeUndefined());
    await act(async () => runTrigger(run.id)?.click());
    await actWaitFor(() => expect(router.state.location.search.run).toBe(run.id));
    await actWaitFor(() => expect(container.textContent).toContain('History result'));

    await act(async () => {
      await router.navigate({ href: '/away' });
    });
    expect(container.textContent).toBe('Destination');

    await act(async () => {
      router.history.back();
    });
    await actWaitFor(() => expect(router.state.location.pathname).toBe('/eval'));
    await actWaitFor(() => expect(router.state.location.search.run).toBe(run.id));
    await actWaitFor(() => expect(container.textContent).toContain('History result'));
  });

  it('keeps history visible alongside the selected run in place, without leaving the page', async () => {
    const run = makeRun('evalRun_newest01', { passed: 1, total: 2 });
    vi.spyOn(api, 'evalRun').mockResolvedValue(makeDetail(run, [makeResult('History result')]));
    const router = await mount(false, {
      runs: { items: [run], nextCursor: null },
      openDialog: false,
    });

    await actWaitFor(() => expect(runTrigger(run.id)).not.toBeUndefined());
    await act(async () => runTrigger(run.id)?.click());
    await actWaitFor(() => expect(router.state.location.search.run).toBe(run.id));
    await actWaitFor(() => expect(container.textContent).toContain('History result'));
    expect(router.state.location.pathname).toBe('/eval');
    expect(container.textContent).toContain('历史运行');
  });

  it('clears the selected run when the expert filter changes', async () => {
    const run = makeRun('evalRun_newest01');
    vi.spyOn(api, 'evalRun').mockResolvedValue(makeDetail(run, [makeResult('Selected result')]));
    const router = await mount(false, {
      url: '/eval?agent=agent-a&run=evalRun_newest01',
      runs: (query) =>
        Promise.resolve(
          query.agentId === 'agent-b'
            ? { items: [], nextCursor: null }
            : { items: [run], nextCursor: null },
        ),
      openDialog: false,
    });
    await actWaitFor(() => expect(container.textContent).toContain('Selected result'));

    await chooseOption('按专家筛选', 'Expert B');
    await actWaitFor(() => expect(router.state.location.search.agent).toBe('agent-b'));
    const search = router.state.location.search as Record<string, unknown>;
    expect(search.run).toBeUndefined();
    expect(search.base).toBeUndefined();
    expect(search.head).toBeUndefined();
    expect(container.textContent).not.toContain('Selected result');
  });

  it('writes comparison open and change to the URL', async () => {
    vi.spyOn(api, 'evalRun').mockResolvedValue(makeDetail(newestRun, []));
    const compare = vi
      .spyOn(api, 'compareEvalRuns')
      .mockImplementation(async (baseId) =>
        comparison(baseId === oldestRun.id ? oldestRun : olderRun, newestRun),
      );
    const router = await mount(false, {
      runs: { items: [newestRun, olderRun, oldestRun], nextCursor: null },
      openDialog: false,
    });

    await actWaitFor(() => expect(container.textContent).toContain('oldest01'));
    await click('对比最近两次');
    await actWaitFor(() => expect(router.state.location.search.base).toBe(olderRun.id));
    expect(router.state.location.search.head).toBe(newestRun.id);
    expect(router.state.location.search.tab).toBe('compare');
    expect(compare).toHaveBeenCalledWith(olderRun.id, newestRun.id);

    await chooseOption('基准运行', shortId(oldestRun.id));
    await actWaitFor(() => expect(router.state.location.search.base).toBe(oldestRun.id));
    expect(router.state.location.search.head).toBe(newestRun.id);
    await actWaitFor(() => expect(compare).toHaveBeenCalledWith(oldestRun.id, newestRun.id));
  });

  it('opens a deep-linked comparison outside the loaded history page', async () => {
    const base = makeRun('evalRun_outbase1');
    const head = makeRun('evalRun_outhead1');
    const compare = vi.spyOn(api, 'compareEvalRuns').mockResolvedValue(comparison(base, head));

    await mount(false, {
      url: '/eval?agent=agent-a&base=evalRun_outbase1&head=evalRun_outhead1',
      runs: { items: [], nextCursor: null },
      openDialog: false,
    });

    await actWaitFor(() => expect(compare).toHaveBeenCalledWith(base.id, head.id));
    expect(document.querySelector('[aria-label="基准运行"]')).not.toBeNull();
  });

  it('shows an invalid run id error with a way back to latest run', async () => {
    vi.spyOn(api, 'evalRun').mockImplementation(async (id) => {
      if (id === 'evalRun_missing1') throw new ApiError(404, '评估运行不存在');
      return makeDetail(newestRun, []);
    });
    const router = await mount(false, {
      url: '/eval?agent=agent-a&run=evalRun_missing1',
      runs: { items: [newestRun], nextCursor: null },
      openDialog: false,
    });

    await actWaitFor(() => expect(container.textContent).toContain('这次评估运行不存在'));
    expect(container.textContent).toContain('评估运行不存在');
    await click('返回最近运行');
    await actWaitFor(() => expect(router.state.location.search.run).toBeUndefined());
    expect(container.textContent).not.toContain('这次评估运行不存在');
    expect(container.textContent).toContain('历史运行');
  });

  it('shows an invalid comparison id error and returns to runs tab', async () => {
    vi.spyOn(api, 'compareEvalRuns').mockRejectedValue(new ApiError(404, '评估运行不存在'));
    const router = await mount(false, {
      url: '/eval?agent=agent-a&base=evalRun_missing1&head=evalRun_missing2',
      runs: { items: [], nextCursor: null },
      openDialog: false,
    });

    await actWaitFor(() => expect(document.body.textContent).toContain('评估运行不存在'));
    await click('返回评估运行');
    await actWaitFor(() => expect(router.state.location.search.base).toBeUndefined());
    expect(router.state.location.search.head).toBeUndefined();
    expect(router.state.location.search.tab).toBe('runs');
  });
});

describe('evaluation cases URL filter and search', () => {
  const cases: EvalCase[] = [
    {
      ...testCase,
      id: 'case-llm',
      name: 'Alpha LLM',
      prompt: 'Explain billing rules',
      judgeMode: 'llm',
    },
    {
      ...testCase,
      id: 'case-contains',
      name: 'Gamma Contains',
      prompt: 'Check status output',
      judgeMode: 'contains',
    },
    {
      ...testCase,
      id: 'case-tools',
      name: 'Beta Tools',
      prompt: 'Search handbook',
      judgeMode: 'llm',
      expectedTools: ['Read'],
    },
  ];

  async function typeSearch(value: string) {
    const input = document.querySelector<HTMLInputElement>('input[aria-label="搜索用例"]');
    if (!input) throw new Error('Missing case search input');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    return input;
  }

  it('restores query and filter from the URL and renders matching cases', async () => {
    await mount(false, {
      url: '/eval?agent=agent-a&tab=cases&q=billing&filter=llm',
      openDialog: false,
      cases,
    });

    await actWaitFor(() => expect(container.textContent).toContain('Alpha LLM'));
    const input = document.querySelector<HTMLInputElement>('input[aria-label="搜索用例"]');
    expect(input?.value).toBe('billing');
    expect(button('LLM 评判').getAttribute('aria-checked')).toBe('true');
    expect(container.textContent).not.toContain('Gamma Contains');
    expect(container.textContent).not.toContain('Beta Tools');
  });

  it('respects IME composition, syncs search to URL with replace, and clears on reset', async () => {
    vi.useFakeTimers();
    try {
      const router = await mount(false, {
        url: '/eval?agent=agent-a&tab=cases',
        openDialog: false,
        cases,
      });

      await actWaitFor(() => expect(container.textContent).toContain('Alpha LLM'));
      const input = document.querySelector<HTMLInputElement>('input[aria-label="搜索用例"]');
      if (!input) throw new Error('Missing case search input');

      await act(async () => {
        input.dispatchEvent(new Event('compositionstart', { bubbles: true }));
      });
      await typeSearch('Beta');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(260);
      });
      expect(router.state.location.search.q).toBeUndefined();

      await act(async () => {
        input.dispatchEvent(new Event('compositionend', { bubbles: true }));
      });
      await actWaitFor(() => expect(router.state.location.search.q).toBe('Beta'));
      expect(container.textContent).toContain('Beta Tools');
      expect(container.textContent).not.toContain('Alpha LLM');

      await click('包含匹配');
      await actWaitFor(() => expect(router.state.location.search.filter).toBe('contains'));
      await actWaitFor(() => expect(container.textContent).toContain('没有匹配的用例'));

      await click('重置筛选');
      await actWaitFor(() => expect(router.state.location.search.q).toBeUndefined());
      expect(router.state.location.search.filter).toBeUndefined();
      expect(container.textContent).toContain('Alpha LLM');
      expect(container.textContent).toContain('Gamma Contains');
    } finally {
      vi.useRealTimers();
    }
  });
});
