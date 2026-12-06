import { describe, expect, it, mock, spyOn } from 'bun:test';
import { link, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { createOpenUiDefinitions, PERSONAL_MEMORY_FILENAME, segmentOpenUi } from '@agentport/shared';
import * as LC from '@openuidev/lang-core';
import { openuiChatLibrary } from '@openuidev/react-ui/genui-lib';

import spec from '../src/generated/openui.spec.json' with { type: 'json' };
import * as Core from '../src/index.js';
import { openuiSystemPrompt } from '../src/openui.js';

async function withTempRoot(run: (root: string) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'core-functional-')));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function waitUntil(check: () => void, ms = 1_000) {
  for (const t0 = performance.now(); ; await Bun.sleep(10)) {
    try {
      check();
      return;
    } catch (err) {
      if (performance.now() - t0 >= ms) throw err;
    }
  }
}

async function rejectedError(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (err) {
    if (err instanceof Error) return err;
    throw new Error(`Expected Error rejection, got ${String(err)}`);
  }
  throw new Error('Expected promise to reject');
}

describe('core workspace, security and OpenUI contracts', () => {
  it('renders the official .claude workspace and round-trips all official files', () => {
    const hooks = {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'bash .claude/hooks/guard.sh' }] }],
    };
    const rootSkill = {
      slug: 'triage',
      name: '分诊',
      description: '按严重级别归类',
      body: '先复现再定位。',
    };
    const childSkill = {
      slug: 'cite',
      name: '引用',
      description: '附出处链接',
      body: '每条结论附链接。',
    };
    const style = {
      slug: 'brief',
      description: '简明输出',
      keepCodingInstructions: true,
      body: '三行内给出结论。',
    };
    const rendered = Core.renderWorkspace({
      agent: {
        slug: 'lead',
        name: '主控专家',
        description: '统筹执行',
        model: 'claude-sonnet-4-5',
        systemPrompt: '你是主控专家。\n\n## 步骤\n\n1. 先核对约束。',
        maxTurns: 12,
        permissionMode: 'dontAsk',
        effort: 'high',
        serverNames: ['docs'],
      },
      servers: [
        { name: 'docs', entry: { type: 'http', url: 'https://docs.example.com/mcp', headers: {} } },
        {
          name: 'search',
          entry: { type: 'http', url: 'https://search.example.com/mcp', headers: {} },
        },
      ],
      skills: [rootSkill],
      subAgents: [
        {
          slug: 'researcher',
          name: '调研员',
          description: '检索依据',
          model: 'claude-sonnet-4-5',
          systemPrompt: '负责检索依据。',
          maxTurns: 6,
          effort: 'medium',
          serverNames: ['search'],
          skills: [childSkill],
        },
      ],
      rules: [{ slug: 'style', content: '保持简洁。', globs: 'src/**/*.{ts,tsx},scripts/*.mjs' }],
      outputStyles: [style],
      selectedOutputStyle: style.slug,
      hooks,
      hookFiles: [{ path: 'guard.sh', content: '#!/bin/sh\nexit 0\n', executable: true }],
    });

    const claude = {
      name: '主控专家',
      systemPrompt: '你是主控专家。\n\n## 步骤\n\n1. 先核对约束。',
    };
    expect(Core.parseClaudeMd(rendered.claudeMd)).toEqual(claude);
    expect(Core.parseClaudeMd(rendered.claudeMd.replace(/\n/g, '\r\n'))).toEqual(claude);
    expect(rendered.claudeMd).toContain('`docs`');
    expect(rendered.claudeMd).not.toContain('`search`');
    expect(Core.parseMcpJson(rendered.mcpJson).map((s) => s.name)).toEqual(['docs', 'search']);

    const triage = rendered.skills.find((s) => s.slug === 'triage');
    expect(triage).toBeDefined();
    expect(Core.parseSkillMd(triage?.content ?? '').skill).toEqual(rootSkill);

    const sub = rendered.subAgents[0];
    expect(sub?.content).toContain('memory: project');
    expect(Core.parseChildAgentMd(sub?.content ?? '', '/child')).toEqual({
      slug: 'researcher',
      name: '调研员',
      description: '检索依据',
      model: 'claude-sonnet-4-5',
      maxTurns: 6,
      effort: 'medium',
      skills: ['cite'],
      mcpServers: ['search'],
      disallowedTools: expect.arrayContaining(['Agent']),
      systemPrompt: '负责检索依据。',
    });
    expect(Core.parseRuleMd(rendered.rules[0]?.content ?? '', 'style', '/r')).toEqual({
      slug: 'style',
      content: '保持简洁。',
      globs: 'src/**/*.{ts,tsx}, scripts/*.mjs',
    });
    expect(Core.parseOutputStyleMd(rendered.outputStyles[0]?.content ?? '', 'brief', '/s')).toEqual(style);
    expect(JSON.parse(rendered.settingsJson)).toMatchObject({ outputStyle: 'brief', hooks });
    expect(rendered.hookFiles).toEqual([{ path: 'guard.sh', content: '#!/bin/sh\nexit 0\n', executable: true }]);
    expect(() =>
      Core.renderWorkspace({
        agent: { slug: 'a', name: 'A', model: 'm', systemPrompt: 'p', maxTurns: 3 },
        servers: [],
        hookFiles: [{ path: '../escape.sh', content: '', executable: false }],
      }),
    ).toThrow(Core.AppError);
  });

  it('encrypts and decrypts secrets without leaking plaintext and detects key or payload tampering', async () => {
    const key = Buffer.alloc(32, 7).toString('base64url');
    const wrong = Buffer.alloc(32, 9).toString('base64url');
    const plain = { OPENAI_API_KEY: 'sk-live-secret-9999', DB_PASSWORD: 'p@ss:中文!' };
    const [a, b] = await Promise.all([Core.encryptSecrets(plain, key), Core.encryptSecrets(plain, key)]);
    expect(a).not.toBe(b);
    for (const s of ['OPENAI_API_KEY', 'sk-live-secret-9999', 'DB_PASSWORD', 'p@ss']) {
      expect(a).not.toContain(s);
    }
    expect(await Core.decryptSecrets(a, key)).toEqual(plain);
    await rejectedError(Core.decryptSecrets(a, wrong));
    const buf = Buffer.from(a, 'base64url');
    buf[buf.length - 1] = (buf[buf.length - 1] ?? 0) ^ 0xff;
    await rejectedError(Core.decryptSecrets(buf.toString('base64url'), key));
  });

  it('publishes immutable output snapshots, reads deliverables, and blocks traversal or link escapes', async () => {
    await withTempRoot(async (root) => {
      const id = { root, slug: 'agent-a', conversationId: 'conv_1' };
      const pub = (runId: string, n: number) =>
        Core.publishOutputSnapshot({
          ...id,
          runId,
          status: 'succeeded',
          userMessageId: `msg-u${n}`,
          afterMessageId: `msg-a${n}`,
        });
      const read = (runId: string, path: string) =>
        Core.readOutputFile({ ...id, runId, path }).then((r) => r.data.toString('utf8'));

      const d1 = await Core.prepareOutputDraft({ ...id, runId: 'run_1' });
      await writeFile(join(d1, 'report.md'), '# 报告 v1\n');
      await mkdir(dirname(join(d1, 'data/table.csv')), { recursive: true });
      await writeFile(join(d1, 'data/table.csv'), 'a,b\n1,2\n');
      await pub('run_1', 1);

      const listed = await Core.listOutputFiles({ ...id, limit: 50 });
      expect(listed.items.map((i) => [i.path, i.mediaType])).toEqual([
        ['data/table.csv', 'text/csv'],
        ['report.md', 'text/markdown'],
      ]);
      expect(await read('run_1', 'report.md')).toBe('# 报告 v1\n');

      const d2 = await Core.prepareOutputDraft({ ...id, runId: 'run_2', sourceRunId: 'run_1' });
      await writeFile(join(d2, 'report.md'), '# 报告 v2\n');
      await pub('run_2', 2);
      for (const [r, txt] of [
        ['run_1', '# 报告 v1\n'],
        ['run_2', '# 报告 v2\n'],
      ] as const) {
        expect(await read(r, 'report.md')).toBe(txt);
      }

      expect(await rejectedError(read('run_1', '../outside.md'))).toBeInstanceOf(Core.AppError);
      expect(
        await rejectedError(
          Core.prepareOutputDraft({
            root,
            slug: '../escape',
            conversationId: 'conv_1',
            runId: 'run_bad',
          }),
        ),
      ).toBeInstanceOf(Core.AppError);

      const outside = join(root, 'outside.txt');
      await writeFile(outside, 'secret');
      const d3 = await Core.prepareOutputDraft({ ...id, runId: 'run_3' });
      await symlink(outside, join(d3, 'leak.md'));
      expect(await rejectedError(pub('run_3', 3))).toBeInstanceOf(Core.AppError);

      const snap = join(root, id.slug, 'conversation-outputs', id.conversationId, 'runs/run_1/files');
      const outDir = join(root, 'outside-dir');
      await mkdir(outDir);
      await writeFile(join(outDir, 'table.csv'), 'stolen');
      await rm(join(snap, 'data'), { recursive: true });
      await symlink(outDir, join(snap, 'data'));
      expect(await rejectedError(read('run_1', 'data/table.csv'))).toMatchObject({
        code: 'INVALID_INPUT',
      });
    });
  });

  it('isolates personal memory projections per businessId and rejects symlink or hard-link escapes', async () => {
    await withTempRoot(async (root) => {
      const [uA, uB] = ['user.alpha', '用户'.repeat(40)];
      const [dA, dB] = [Core.personalMemoryDir(root, uA), Core.personalMemoryDir(root, uB)];
      expect(dA).not.toBe(dB);
      expect(Core.personalMemoryPath(root, uA)).toBe(join(dA, PERSONAL_MEMORY_FILENAME));

      await Core.writePersonalMemoryProjection(root, uA, '# Alpha 偏好\n');
      await Core.writePersonalMemoryProjection(root, uB, '# Beta 偏好\n');
      expect(await readFile(Core.personalMemoryPath(root, uA), 'utf8')).toBe('# Alpha 偏好\n');
      expect(await readFile(Core.personalMemoryPath(root, uB), 'utf8')).toBe('# Beta 偏好\n');
      expect((await stat(Core.personalMemoryPath(root, uA))).mode & 0o777).toBe(0o600);
      expect((await stat(dA)).mode & 0o777).toBe(0o700);

      const outFile = join(root, 'outside.md');
      await writeFile(outFile, 'untouched');
      for (const [u, fn] of [
        ['user.symlink', symlink],
        ['user.hardlink', link],
      ] as const) {
        await mkdir(Core.personalMemoryDir(root, u), { recursive: true });
        await fn(outFile, Core.personalMemoryPath(root, u));
        expect((await rejectedError(Core.writePersonalMemoryProjection(root, u, 'hack'))).message).toMatch(
          /without links/,
        );
        expect(await readFile(outFile, 'utf8')).toBe('untouched');
      }

      const outDir = join(root, 'outside-dir');
      await mkdir(outDir);
      await symlink(outDir, Core.personalMemoryDir(root, 'user.linked-dir'));
      expect(
        (await rejectedError(Core.writePersonalMemoryProjection(root, 'user.linked-dir', 'hack'))).message,
      ).toMatch(/real directory/);
      expect(await readdir(outDir)).toEqual([]);
    });
  });

  it('redacts Bearer, sk-, ghp_ credentials and literal keyword policies', () => {
    const base = {
      id: 'pol_secret',
      name: 'Secret Policy',
      version: 1,
      direction: 'outbound' as const,
      action: 'redact' as const,
      matchType: 'secret' as const,
      pattern: '',
      caseSensitive: false,
      agentId: null,
      priority: 100,
      enabled: true,
    };
    const kw = {
      ...base,
      id: 'pol_kw',
      matchType: 'keyword' as const,
      pattern: 'a.b[c](d)+?^{}$|\\',
    };
    const rows = [
      ['Authorization: Bearer abcdefgh and Bearer short7', base, 'Authorization: Bearer *** and Bearer short7'],
      [
        'keys sk-1234567890 ghp_1234567890123456 and short sk-123456789 ghp_123456789012345',
        base,
        'keys [REDACTED] [REDACTED] and short sk-123456789 ghp_123456789012345',
      ],
      ['Authorization: Bearer sk-1234567890', base, 'Authorization: [REDACTED]'],
      ['match a.b[c](d)+?^{}$|\\ literally, not axb[c](d)', kw, 'match [REDACTED] literally, not axb[c](d)'],
    ] as const;
    for (const [text, policy, expected] of rows) {
      expect(Core.evaluateContentPolicy({ text, policies: [policy], direction: 'outbound' })).toMatchObject({
        action: 'redact',
        text: expected,
      });
    }

    const rxPol = { ...base, id: 'pol_rx', matchType: 'regex' as const, pattern: 'tok_[0-9]+', caseSensitive: true };
    for (let i = 0; i < 3; i += 1) {
      expect(
        Core.evaluateContentPolicy({ text: 'a tok_12 and tok_34', policies: [rxPol], direction: 'outbound' }),
      ).toMatchObject({ action: 'redact', text: 'a [REDACTED] and [REDACTED]' });
      expect(Core.evaluateContentPolicy({ text: 'a tok_12', policies: [rxPol], direction: 'outbound' })).toMatchObject({
        action: 'redact',
        text: 'a [REDACTED]',
      });
    }
    for (let i = 0; i < 520; i += 1) {
      const p = { ...rxPol, id: `pol_evict_${i}`, pattern: `secret_pat_${i}` };
      expect(
        Core.evaluateContentPolicy({ text: `val secret_pat_${i} ok`, policies: [p], direction: 'outbound' }),
      ).toMatchObject({ action: 'redact', text: 'val [REDACTED] ok' });
    }
  });

  it('matches the committed OpenUI spec with official/shared definitions and drives reactive Query re-execution', async () => {
    const defs = createOpenUiDefinitions(
      {
        defineComponent: LC.defineComponent,
        action: LC.action,
        reactive: <T extends object>(s: T): T => {
          LC.markReactive(s);
          return s;
        },
      },
      {},
    );
    const shared = LC.createLibrary({
      root: defs.root,
      components: defs.components as unknown as LC.DefinedComponent[],
      componentGroups: defs.componentGroups,
    });
    const official = openuiChatLibrary.toSpec();
    expect(spec.root).toBe(defs.root);
    expect(Object.keys(spec.components)).toEqual(defs.components.map((c) => c.name));
    expect(Object.keys(spec.components)).toEqual(Object.keys(official.components));
    expect(spec.componentGroups).toEqual(official.componentGroups ?? []);
    expect(spec.schema as unknown as LC.LibraryJSONSchema).toEqual(shared.toJSONSchema());
    expect(spec.schema as unknown as LC.LibraryJSONSchema).toEqual(openuiChatLibrary.toJSONSchema());

    const parser = LC.createParser(shared.toJSONSchema(), 'Card');
    const inParsed = parser.parse('root = Card([i])\ni = Input("name", "ph", "text", null, $name)\n$name = "Ada"');
    expect(inParsed.meta.errors).toEqual([]);
    expect(JSON.stringify(inParsed.root?.props.children)).toContain('"k":"StateRef"');

    const parsed: LC.ParseResult = parser.parse(
      '$status = "open"\nroot = Card([t])\nt = Table([Col("Title", tickets.rows.title)])\ntickets = Query("list_tickets", { status: $status }, { rows: [] })',
    );
    expect(parsed.meta.errors).toEqual([]);
    const store = LC.createStore();
    store.initialize(parsed.stateDeclarations, {});
    const callTool = mock(async (name: string, args: Record<string, unknown>) => ({
      rows: [{ title: `${name}:${String(args.status)}` }],
    }));
    const mgr = LC.createQueryManager({ callTool } as never);
    mgr.activate();
    const evalQ = () => {
      const ctx: LC.EvaluationContext = {
        getState: (n) => store.get(n),
        resolveRef: (n) => mgr.getResult(n),
      };
      mgr.evaluateQueries(
        parsed.queryStatements.map((s) => ({
          statementId: s.statementId,
          toolName: s.toolAST ? String(LC.evaluate(s.toolAST, ctx)) : '',
          args: s.argsAST ? LC.evaluate(s.argsAST, ctx) : null,
          defaults: s.defaultsAST ? LC.evaluate(s.defaultsAST, ctx) : null,
          deps: undefined,
          complete: s.complete,
        })),
      );
    };
    try {
      evalQ();
      await waitUntil(() => expect(callTool).toHaveBeenCalledTimes(1));
      expect(callTool).toHaveBeenLastCalledWith('list_tickets', { status: 'open' });
      store.set('$status', 'closed');
      evalQ();
      await waitUntil(() => expect(callTool).toHaveBeenCalledTimes(2));
      expect(callTool).toHaveBeenLastCalledWith('list_tickets', { status: 'closed' });
      expect(mgr.getResult('tickets')).toEqual({ rows: [{ title: 'list_tickets:closed' }] });
    } finally {
      mgr.dispose();
      store.dispose();
    }
  });

  it('resolves OpenUI responses without stale multi-block carry-over or baseline poisoning', () => {
    const f = (s: string) => `\`\`\`openui-lang\n${s}\n\`\`\``;
    const blockA = 'root = Card([title])\ntitle = TextContent("Panel A")';
    const blockB = 'root = Card([summary])\nsummary = TextContent("Panel B")';
    const fresh = 'root = Card([heading])\nheading = TextContent("Fresh UI")';
    const multi = `${f(blockA)}\n\n${f(blockB)}`;
    const single = f(blockA);

    expect(Core.resolveOpenUiResponseDetailed(multi, f(fresh))).toEqual({
      text: f(fresh),
      diagnostics: [],
      usable: true,
    });
    const rows: Array<[string, string, boolean, string | null, string[], string[], Array<[string, string]>]> = [
      [multi, f('title = TextContent("Panel A v2")'), true, null, ['Panel A v2', blockB], [], []],
      [single, f('???'), true, single, [], [], [['s0', 'invalid-program']]],
      [single, f('title = TextContent(missingVar)'), true, single, [], [], [['s0', 'invalid-program']]],
      ['', f('title = TextContent("Orphan patch")'), false, null, [], [], [['s0', 'missing-baseline']]],
      [
        `${single}\n\n${f('root = Card([missingRef])')}`,
        `${f('title = TextContent("Panel A v3")')}\n\n${f('extra = TextContent("Patch")')}`,
        true,
        null,
        ['Panel A v3'],
        ['missingRef'],
        [['s1', 'missing-baseline']],
      ],
    ];
    for (const [prev, resp, usable, exact, has, lacks, diags] of rows) {
      const r = Core.resolveOpenUiResponseDetailed(prev, resp);
      expect(r.usable).toBe(usable);
      expect(r.diagnostics).toEqual(diags.map(([blockKey, code]) => expect.objectContaining({ blockKey, code })));
      if (exact !== null) expect(r.text).toBe(exact);
      for (const s of has) expect(r.text).toContain(s);
      for (const s of lacks) expect(r.text).not.toContain(s);
    }
  });

  it('builds openuiSystemPrompt with bindings without tools and converges when tools lack outputSchema', () => {
    const tool = {
      name: 'mcp__demo__list',
      description: 'List demo records',
      inputSchema: { type: 'object', properties: { filter: { type: 'string' } } },
    };
    const rows = [
      [
        [],
        ['$varName = defaultValue', '@Set', '@Reset', '## Built-in Functions', 'Example 1'],
        ['Every response is a single Card'],
      ],
      [
        [tool],
        ['mcp__demo__list', 'Example 6'],
        [
          'Example 1',
          '→ object',
          '- mcp__demo__list: `{}`',
          'Every response is a single Card',
          'When asked about data, generate realistic/plausible data',
        ],
      ],
    ] as const;
    for (const [tools, has, lacks] of rows) {
      const p = openuiSystemPrompt([...tools]);
      for (const s of has) expect(p).toContain(s);
      for (const s of lacks) expect(p).not.toContain(s);
    }
  });

  it('segments CommonMark outer fences, opener-line code, and unclosed EOF fences', () => {
    const outer =
      '````markdown\n```ts\nconst x = 1;\n```\n```openui-lang\nroot = Card([t])\nt = TextContent("nested")\n```\n````';
    const tilde = '~~~markdown\n```openui-lang\nroot = Card([t])\nt = TextContent("nested")\n```\n~~~';
    const rows: Array<[string, ReturnType<typeof segmentOpenUi>]> = [
      [outer, [{ kind: 'markdown', text: outer }]],
      [
        '```openui-lang root = Card([t])\nt = TextContent("hi")\n```',
        [{ kind: 'openui', text: 'root = Card([t])\nt = TextContent("hi")', blockKey: 's0' }],
      ],
      ['```openui-lang root = Card([t])\n```', [{ kind: 'openui', text: 'root = Card([t])', blockKey: 's0' }]],
      [
        'Intro\n```openui-lang\nroot = Card([t])\nt = TextContent("eof")',
        [
          { kind: 'markdown', text: 'Intro\n' },
          { kind: 'openui', text: 'root = Card([t])\nt = TextContent("eof")', blockKey: 's0' },
        ],
      ],
      [
        '```openui-lang title = TextContent("Updated")```\n\nHere is the updated card:\n\n```openui-lang\nroot = Card([t])\nt = TextContent("Real")\n```',
        [
          {
            kind: 'markdown',
            text: '```openui-lang title = TextContent("Updated")```\n\nHere is the updated card:\n\n',
          },
          { kind: 'openui', text: 'root = Card([t])\nt = TextContent("Real")', blockKey: 's0' },
        ],
      ],
      [tilde, [{ kind: 'markdown', text: tilde }]],
    ];
    for (const [input, expected] of rows) expect(segmentOpenUi(input, false)).toEqual(expected);
  });

  it('extracts declared Query and Mutation tool names and ignores unrelated strings', () => {
    const prog = [
      'root = Card([hdr, txt, btn])',
      'hdr = CardHeader("Mutation(\\"fake_mut\\", {})", "Query(\\"fake_hdr\\", {}, {})")',
      'txt = TextContent("Query(\\"fake_txt\\", {}, {})")',
      'q = Query("tool_a", { status: "open" }, { rows: [] })',
      'm = Mutation("tool_b", { id: 1 })',
      'btn = Button("Run", Action([@Run(m), @Run(q)]))',
    ].join('\n');
    expect(Core.declaredOpenUiTools(prog)).toEqual(new Set(['tool_a', 'tool_b']));
    expect(Core.declaredOpenUiTools('')).toEqual(new Set());
  });

  it('caches HKDF key derivation per key, evicts beyond bound, and never caches failures', async () => {
    const origDerive = crypto.subtle.deriveKey.bind(crypto.subtle);
    const spy = spyOn(crypto.subtle, 'deriveKey');
    try {
      const keyA = Buffer.alloc(32, 0x31).toString('base64url');
      const plain = { API_KEY: 'sk-cache-test' };
      const c1 = await Core.encryptSecrets(plain, keyA);
      const c2 = await Core.encryptSecrets(plain, keyA);
      expect(await Core.decryptSecrets(c1, keyA)).toEqual(plain);
      expect(await Core.decryptSecrets(c2, keyA)).toEqual(plain);
      expect(spy).toHaveBeenCalledTimes(1);

      const keyErr = Buffer.alloc(32, 0x32).toString('base64url');
      spy.mockImplementationOnce(() => Promise.reject(new Error('transient derive failure')));
      expect((await rejectedError(Core.encryptSecrets(plain, keyErr))).message).toContain('transient derive failure');
      spy.mockImplementation((...args) => origDerive(...args));
      const cErr = await Core.encryptSecrets(plain, keyErr);
      expect(await Core.decryptSecrets(cErr, keyErr)).toEqual(plain);
      expect(spy).toHaveBeenCalledTimes(3);

      for (let i = 0; i < 16; i += 1) {
        const k = Buffer.alloc(32, 0x40 + i).toString('base64url');
        await Core.encryptSecrets(plain, k);
      }
      expect(spy).toHaveBeenCalledTimes(19);
      await Core.encryptSecrets(plain, keyA);
      expect(spy).toHaveBeenCalledTimes(20);
    } finally {
      spy.mockRestore();
    }
  });

  it('skips EXPIRE in appendStreamEvent only when refreshTtl is false', async () => {
    const send = mock(async () => '1-0');
    const expire = mock(async () => 1);
    const redis = { send, expire };

    await Core.appendStreamEvent(redis, 'stream:run_1', { type: 'run_started' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(expire).toHaveBeenCalledTimes(1);

    await Core.appendStreamEvent(redis, 'stream:run_1', { type: 'text_delta' }, { refreshTtl: false });
    expect(send).toHaveBeenCalledTimes(2);
    expect(expire).toHaveBeenCalledTimes(1);

    await Core.appendStreamEvent(redis, 'stream:run_1', { type: 'run_finished' }, { refreshTtl: true });
    expect(send).toHaveBeenCalledTimes(3);
    expect(expire).toHaveBeenCalledTimes(2);
  });

  it('discards unchanged multi-file output drafts and detects same-size byte modifications', async () => {
    await withTempRoot(async (root) => {
      const id = { root, slug: 'agent-out', conversationId: 'conv_fast' };
      const payloadA = Buffer.alloc(1024 * 1024, 0x41);
      const payloadB = Buffer.alloc(1024 * 1024, 0x42);

      const d1 = await Core.prepareOutputDraft({ ...id, runId: 'run_1' });
      await writeFile(join(d1, 'a.bin'), payloadA);
      await mkdir(join(d1, 'sub'), { recursive: true });
      await writeFile(join(d1, 'sub', 'b.bin'), payloadB);
      await Core.publishOutputSnapshot({
        ...id,
        runId: 'run_1',
        status: 'succeeded',
        userMessageId: 'u1',
        afterMessageId: 'a1',
      });

      await Core.prepareOutputDraft({ ...id, runId: 'run_2', sourceRunId: 'run_1' });
      const mount2 = join(root, 'mount-2');
      await mkdir(join(mount2, 'sub'), { recursive: true });
      await writeFile(join(mount2, 'a.bin'), payloadA);
      await writeFile(join(mount2, 'sub', 'b.bin'), payloadB);
      await Core.captureOutputDraft({ ...id, runId: 'run_2', sourceDir: mount2 });
      await Core.publishOutputSnapshot({
        ...id,
        runId: 'run_2',
        status: 'succeeded',
        userMessageId: 'u2',
        afterMessageId: 'a2',
      });
      const afterUnchanged = await Core.listOutputFiles({ ...id, limit: 20 });
      expect(new Set(afterUnchanged.items.map((x) => x.runId))).toEqual(new Set(['run_1']));

      const d3 = await Core.prepareOutputDraft({ ...id, runId: 'run_3' });
      const modifiedSameSize = Buffer.from(payloadA);
      modifiedSameSize[modifiedSameSize.length - 1] = 0x5a;
      await writeFile(join(d3, 'a.bin'), modifiedSameSize);
      await Core.publishOutputSnapshot({
        ...id,
        runId: 'run_3',
        status: 'succeeded',
        userMessageId: 'u3',
        afterMessageId: 'a3',
      });
      const r3Files = await Core.listOutputFiles({ ...id, runId: 'run_3', limit: 20 });
      expect(r3Files.items.map((x) => x.path)).toEqual(['a.bin']);
      expect((await Core.readOutputFile({ ...id, runId: 'run_3', path: 'a.bin' })).data).toEqual(modifiedSameSize);

      const outside = join(root, 'outside-capture.txt');
      await writeFile(outside, 'leak');
      const badMount = join(root, 'mount-bad');
      await mkdir(badMount, { recursive: true });
      await symlink(outside, join(badMount, 'leak.txt'));
      expect(
        await rejectedError(Core.captureOutputDraft({ ...id, runId: 'run_4', sourceDir: badMount })),
      ).toBeInstanceOf(Core.AppError);
    });
  });
});
