import { describe, expect, it, mock } from 'bun:test';
import {
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  createOpenUiDefinitions,
  PERSONAL_MEMORY_FILENAME,
  segmentOpenUi,
} from '@agentport/shared';
import {
  action,
  createLibrary,
  createParser,
  createQueryManager,
  createStore,
  type DefinedComponent,
  defineComponent,
  type EvaluationContext,
  evaluate,
  type LibraryJSONSchema,
  markReactive,
  type ParseResult,
} from '@openuidev/lang-core';
import { openuiChatLibrary } from '@openuidev/react-ui/genui-lib';
import { evaluateContentPolicy } from '../src/content-policy.js';
import { AppError } from '../src/errors.js';
import spec from '../src/generated/openui.spec.json' with { type: 'json' };
import { parseMcpJson } from '../src/mcp-json.js';
import {
  parseChildAgentMd,
  parseClaudeMd,
  parseOutputStyleMd,
  parseRuleMd,
} from '../src/official-files.js';
import { openuiSystemPrompt } from '../src/openui-prompt.js';
import { declaredOpenUiTools, resolveOpenUiResponseDetailed } from '../src/openui-response.js';
import {
  listOutputFiles,
  prepareOutputDraft,
  publishOutputSnapshot,
  readOutputFile,
} from '../src/outputs.js';
import {
  personalMemoryDir,
  personalMemoryPath,
  writePersonalMemoryProjection,
} from '../src/personal-memory.js';
import { decryptSecrets, encryptSecrets } from '../src/secrets.js';
import { parseSkillMd } from '../src/skill-md.js';
import { renderWorkspace } from '../src/workspace.js';

async function withTempRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'core-functional-')));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function waitUntil(assertion: () => void, timeoutMs = 1_000): Promise<void> {
  const started = performance.now();
  for (;;) {
    try {
      assertion();
      return;
    } catch (error) {
      if (performance.now() - started >= timeoutMs) throw error;
      await Bun.sleep(10);
    }
  }
}

describe('core workspace, security and OpenUI contracts', () => {
  it('renders the official .claude workspace and round-trips all official files', () => {
    const hooks = {
      PreToolUse: [
        {
          matcher: 'Bash',
          hooks: [{ type: 'command', command: 'bash .claude/hooks/guard.sh' }],
        },
      ],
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

    const rendered = renderWorkspace({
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

    expect(parseClaudeMd(rendered.claudeMd)).toEqual({
      name: '主控专家',
      systemPrompt: '你是主控专家。\n\n## 步骤\n\n1. 先核对约束。',
    });
    expect(parseClaudeMd(rendered.claudeMd.replace(/\n/g, '\r\n'))).toEqual({
      name: '主控专家',
      systemPrompt: '你是主控专家。\n\n## 步骤\n\n1. 先核对约束。',
    });
    expect(rendered.claudeMd).toContain('`docs`');
    expect(rendered.claudeMd).not.toContain('`search`');

    const servers = parseMcpJson(rendered.mcpJson);
    expect(servers.map((server) => server.name)).toEqual(['docs', 'search']);

    const triageSkill = rendered.skills.find((item) => item.slug === 'triage');
    expect(triageSkill).toBeDefined();
    expect(parseSkillMd(triageSkill?.content ?? '').skill).toEqual(rootSkill);

    const researcher = rendered.subAgents[0];
    expect(researcher?.content).toContain('memory: project');
    expect(parseChildAgentMd(researcher?.content ?? '', '/child')).toEqual({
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

    expect(parseRuleMd(rendered.rules[0]?.content ?? '', 'style', '/r')).toEqual({
      slug: 'style',
      content: '保持简洁。',
      globs: 'src/**/*.{ts,tsx}, scripts/*.mjs',
    });
    expect(parseOutputStyleMd(rendered.outputStyles[0]?.content ?? '', 'brief', '/s')).toEqual(
      style,
    );

    const settings = JSON.parse(rendered.settingsJson) as {
      outputStyle?: string;
      hooks?: unknown;
    };
    expect(settings.outputStyle).toBe('brief');
    expect(settings.hooks).toEqual(hooks);
    expect(rendered.hookFiles).toEqual([
      { path: 'guard.sh', content: '#!/bin/sh\nexit 0\n', executable: true },
    ]);

    expect(() =>
      renderWorkspace({
        agent: { slug: 'a', name: 'A', model: 'm', systemPrompt: 'p', maxTurns: 3 },
        servers: [],
        hookFiles: [{ path: '../escape.sh', content: '', executable: false }],
      }),
    ).toThrow(AppError);
  });

  it('encrypts and decrypts secrets without leaking plaintext and detects key or payload tampering', async () => {
    const key = Buffer.alloc(32, 7).toString('base64url');
    const wrongKey = Buffer.alloc(32, 9).toString('base64url');
    const plaintext = {
      OPENAI_API_KEY: 'sk-live-secret-9999',
      DB_PASSWORD: 'p@ss:中文!',
    };

    const first = await encryptSecrets(plaintext, key);
    const second = await encryptSecrets(plaintext, key);

    expect(first).not.toBe(second);
    for (const leaked of ['OPENAI_API_KEY', 'sk-live-secret-9999', 'DB_PASSWORD', 'p@ss']) {
      expect(first).not.toContain(leaked);
    }

    expect(await decryptSecrets(first, key)).toEqual(plaintext);
    await expect(decryptSecrets(first, wrongKey)).rejects.toThrow();

    const tampered = Buffer.from(first, 'base64url');
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff;
    await expect(decryptSecrets(tampered.toString('base64url'), key)).rejects.toThrow();
  });

  it('publishes immutable output snapshots, reads deliverables, and blocks traversal or link escapes', async () => {
    await withTempRoot(async (root) => {
      const slug = 'agent-a';
      const conversationId = 'conv_1';

      const draft1 = await prepareOutputDraft({ root, slug, conversationId, runId: 'run_1' });
      await writeFile(join(draft1, 'report.md'), '# 报告 v1\n');
      await mkdir(dirname(join(draft1, 'data/table.csv')), { recursive: true });
      await writeFile(join(draft1, 'data/table.csv'), 'a,b\n1,2\n');
      await publishOutputSnapshot({
        root,
        slug,
        conversationId,
        runId: 'run_1',
        status: 'succeeded',
        userMessageId: 'msg-u1',
        afterMessageId: 'msg-a1',
      });

      const listed = await listOutputFiles({ root, slug, conversationId, limit: 50 });
      expect(listed.items.map((item) => [item.path, item.mediaType])).toEqual([
        ['data/table.csv', 'text/csv'],
        ['report.md', 'text/markdown'],
      ]);
      const v1 = await readOutputFile({
        root,
        slug,
        conversationId,
        runId: 'run_1',
        path: 'report.md',
      });
      expect(v1.data.toString('utf8')).toBe('# 报告 v1\n');

      const draft2 = await prepareOutputDraft({
        root,
        slug,
        conversationId,
        runId: 'run_2',
        sourceRunId: 'run_1',
      });
      await writeFile(join(draft2, 'report.md'), '# 报告 v2\n');
      await publishOutputSnapshot({
        root,
        slug,
        conversationId,
        runId: 'run_2',
        status: 'succeeded',
        userMessageId: 'msg-u2',
        afterMessageId: 'msg-a2',
      });

      expect(
        (
          await readOutputFile({ root, slug, conversationId, runId: 'run_1', path: 'report.md' })
        ).data.toString('utf8'),
      ).toBe('# 报告 v1\n');
      expect(
        (
          await readOutputFile({ root, slug, conversationId, runId: 'run_2', path: 'report.md' })
        ).data.toString('utf8'),
      ).toBe('# 报告 v2\n');

      await expect(
        readOutputFile({ root, slug, conversationId, runId: 'run_1', path: '../outside.md' }),
      ).rejects.toBeInstanceOf(AppError);
      await expect(
        prepareOutputDraft({ root, slug: '../escape', conversationId, runId: 'run_bad' }),
      ).rejects.toBeInstanceOf(AppError);

      const outside = join(root, 'outside.txt');
      await writeFile(outside, 'secret');
      const draft3 = await prepareOutputDraft({ root, slug, conversationId, runId: 'run_3' });
      await symlink(outside, join(draft3, 'leak.md'));
      await expect(
        publishOutputSnapshot({
          root,
          slug,
          conversationId,
          runId: 'run_3',
          status: 'succeeded',
          userMessageId: 'msg-u3',
          afterMessageId: 'msg-a3',
        }),
      ).rejects.toBeInstanceOf(AppError);

      const snapshotDir = join(
        root,
        slug,
        'conversation-outputs',
        conversationId,
        'runs',
        'run_1',
        'files',
      );
      const outsideDir = join(root, 'outside-dir');
      await mkdir(outsideDir);
      await writeFile(join(outsideDir, 'table.csv'), 'stolen');
      await rm(join(snapshotDir, 'data'), { recursive: true });
      await symlink(outsideDir, join(snapshotDir, 'data'));

      await expect(
        readOutputFile({ root, slug, conversationId, runId: 'run_1', path: 'data/table.csv' }),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    });
  });

  it('isolates personal memory projections per businessId and rejects symlink or hard-link escapes', async () => {
    await withTempRoot(async (root) => {
      const userA = 'user.alpha';
      const userB = '用户'.repeat(40);
      const dirA = personalMemoryDir(root, userA);
      const dirB = personalMemoryDir(root, userB);
      expect(dirA).not.toBe(dirB);
      expect(personalMemoryPath(root, userA)).toBe(join(dirA, PERSONAL_MEMORY_FILENAME));

      await writePersonalMemoryProjection(root, userA, '# Alpha 偏好\n');
      await writePersonalMemoryProjection(root, userB, '# Beta 偏好\n');

      expect(await readFile(personalMemoryPath(root, userA), 'utf8')).toBe('# Alpha 偏好\n');
      expect(await readFile(personalMemoryPath(root, userB), 'utf8')).toBe('# Beta 偏好\n');
      expect((await stat(personalMemoryPath(root, userA))).mode & 0o777).toBe(0o600);
      expect((await stat(dirA)).mode & 0o777).toBe(0o700);

      const outsideFile = join(root, 'outside.md');
      await writeFile(outsideFile, 'untouched');
      const symlinkUser = 'user.symlink';
      await mkdir(personalMemoryDir(root, symlinkUser), { recursive: true });
      await symlink(outsideFile, personalMemoryPath(root, symlinkUser));
      await expect(writePersonalMemoryProjection(root, symlinkUser, 'hack')).rejects.toThrow(
        /without links/,
      );
      expect(await readFile(outsideFile, 'utf8')).toBe('untouched');

      const hardlinkUser = 'user.hardlink';
      await mkdir(personalMemoryDir(root, hardlinkUser), { recursive: true });
      await link(outsideFile, personalMemoryPath(root, hardlinkUser));
      await expect(writePersonalMemoryProjection(root, hardlinkUser, 'hack')).rejects.toThrow(
        /without links/,
      );
      expect(await readFile(outsideFile, 'utf8')).toBe('untouched');

      const outsideDir = join(root, 'outside-dir');
      await mkdir(outsideDir);
      await symlink(outsideDir, personalMemoryDir(root, 'user.linked-dir'));
      await expect(writePersonalMemoryProjection(root, 'user.linked-dir', 'hack')).rejects.toThrow(
        /real directory/,
      );
      expect(await readdir(outsideDir)).toEqual([]);
    });
  });

  it('redacts Bearer, sk-, ghp_ credentials and literal keyword policies', () => {
    const basePolicy = {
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

    expect(
      evaluateContentPolicy({
        text: 'Authorization: Bearer abcdefgh and Bearer short7',
        policies: [basePolicy],
        direction: 'outbound',
      }),
    ).toMatchObject({ action: 'redact', text: 'Authorization: Bearer *** and Bearer short7' });

    expect(
      evaluateContentPolicy({
        text: 'keys sk-1234567890 ghp_1234567890123456 and short sk-123456789 ghp_123456789012345',
        policies: [basePolicy],
        direction: 'outbound',
      }),
    ).toMatchObject({
      action: 'redact',
      text: 'keys [REDACTED] [REDACTED] and short sk-123456789 ghp_123456789012345',
    });

    expect(
      evaluateContentPolicy({
        text: 'Authorization: Bearer sk-1234567890',
        policies: [basePolicy],
        direction: 'outbound',
      }),
    ).toMatchObject({ action: 'redact', text: 'Authorization: [REDACTED]' });

    expect(
      evaluateContentPolicy({
        text: 'match a.b[c](d)+?^{}$|\\ literally, not axb[c](d)',
        policies: [
          {
            ...basePolicy,
            id: 'pol_kw',
            matchType: 'keyword',
            pattern: 'a.b[c](d)+?^{}$|\\',
          },
        ],
        direction: 'outbound',
      }),
    ).toMatchObject({
      action: 'redact',
      text: 'match [REDACTED] literally, not axb[c](d)',
    });
  });

  it('matches the committed OpenUI spec with official/shared definitions and drives reactive Query re-execution', async () => {
    const reactive = <T extends object>(schema: T): T => {
      markReactive(schema);
      return schema;
    };
    const definitions = createOpenUiDefinitions({ defineComponent, action, reactive }, {});
    const shared = createLibrary({
      root: definitions.root,
      components: definitions.components as unknown as DefinedComponent[],
      componentGroups: definitions.componentGroups,
    });
    const official = openuiChatLibrary.toSpec();

    expect(spec.root).toBe(definitions.root);
    expect(Object.keys(spec.components)).toEqual(definitions.components.map((c) => c.name));
    expect(Object.keys(spec.components)).toEqual(Object.keys(official.components));
    expect(spec.componentGroups).toEqual(official.componentGroups ?? []);
    expect(spec.schema as unknown as LibraryJSONSchema).toEqual(shared.toJSONSchema());
    expect(spec.schema as unknown as LibraryJSONSchema).toEqual(openuiChatLibrary.toJSONSchema());

    const parser = createParser(shared.toJSONSchema(), 'Card');
    const inputParsed = parser.parse(
      'root = Card([i])\ni = Input("name", "ph", "text", null, $name)\n$name = "Ada"',
    );
    expect(inputParsed.meta.errors).toEqual([]);
    expect(JSON.stringify(inputParsed.root?.props.children)).toContain('"k":"StateRef"');

    const program = [
      '$status = "open"',
      'root = Card([t])',
      't = Table([Col("Title", tickets.rows.title)])',
      'tickets = Query("list_tickets", { status: $status }, { rows: [] })',
    ].join('\n');
    const parsed: ParseResult = parser.parse(program);
    expect(parsed.meta.errors).toEqual([]);

    const store = createStore();
    store.initialize(parsed.stateDeclarations, {});
    const callTool = mock(async (name: string, args: Record<string, unknown>) => ({
      rows: [{ title: `${name}:${String(args.status)}` }],
    }));
    const manager = createQueryManager({ callTool } as never);
    manager.activate();

    const evalQueries = () => {
      const ctx: EvaluationContext = {
        getState: (name) => store.get(name),
        resolveRef: (name) => manager.getResult(name),
      };
      manager.evaluateQueries(
        parsed.queryStatements.map((statement) => ({
          statementId: statement.statementId,
          toolName: statement.toolAST ? String(evaluate(statement.toolAST, ctx)) : '',
          args: statement.argsAST ? evaluate(statement.argsAST, ctx) : null,
          defaults: statement.defaultsAST ? evaluate(statement.defaultsAST, ctx) : null,
          deps: undefined,
          complete: statement.complete,
        })),
      );
    };

    try {
      evalQueries();
      await waitUntil(() => expect(callTool).toHaveBeenCalledTimes(1));
      expect(callTool).toHaveBeenLastCalledWith('list_tickets', { status: 'open' });

      store.set('$status', 'closed');
      evalQueries();
      await waitUntil(() => expect(callTool).toHaveBeenCalledTimes(2));
      expect(callTool).toHaveBeenLastCalledWith('list_tickets', { status: 'closed' });
      expect(manager.getResult('tickets')).toEqual({
        rows: [{ title: 'list_tickets:closed' }],
      });
    } finally {
      manager.dispose();
      store.dispose();
    }
  });

  it('resolves OpenUI responses without stale multi-block carry-over or baseline poisoning', () => {
    const blockA = ['root = Card([title])', 'title = TextContent("Panel A")'].join('\n');
    const blockB = ['root = Card([summary])', 'summary = TextContent("Panel B")'].join('\n');
    const previousMulti = `\`\`\`openui-lang\n${blockA}\n\`\`\`\n\n\`\`\`openui-lang\n${blockB}\n\`\`\``;

    const freshBlock = ['root = Card([heading])', 'heading = TextContent("Fresh UI")'].join('\n');
    const replaced = resolveOpenUiResponseDetailed(
      previousMulti,
      `\`\`\`openui-lang\n${freshBlock}\n\`\`\``,
    );
    expect(replaced).toEqual({
      text: `\`\`\`openui-lang\n${freshBlock}\n\`\`\``,
      diagnostics: [],
      usable: true,
    });

    const patched = resolveOpenUiResponseDetailed(
      previousMulti,
      '```openui-lang\ntitle = TextContent("Panel A v2")\n```',
    );
    expect(patched.usable).toBe(true);
    expect(patched.diagnostics).toEqual([]);
    expect(patched.text).toContain('Panel A v2');
    expect(patched.text).toContain(blockB);

    const previousSingle = `\`\`\`openui-lang\n${blockA}\n\`\`\``;

    const emptyStmt = resolveOpenUiResponseDetailed(previousSingle, '```openui-lang\n???\n```');
    expect(emptyStmt.usable).toBe(true);
    expect(emptyStmt.text).toBe(previousSingle);
    expect(emptyStmt.diagnostics).toEqual([
      expect.objectContaining({ blockKey: 's0', code: 'invalid-program' }),
    ]);

    const unresolvedPatch = resolveOpenUiResponseDetailed(
      previousSingle,
      '```openui-lang\ntitle = TextContent(missingVar)\n```',
    );
    expect(unresolvedPatch.usable).toBe(true);
    expect(unresolvedPatch.text).toBe(previousSingle);
    expect(unresolvedPatch.diagnostics).toEqual([
      expect.objectContaining({ blockKey: 's0', code: 'invalid-program' }),
    ]);

    const unanchored = resolveOpenUiResponseDetailed(
      '',
      '```openui-lang\ntitle = TextContent("Orphan patch")\n```',
    );
    expect(unanchored.usable).toBe(false);
    expect(unanchored.diagnostics).toEqual([
      expect.objectContaining({ blockKey: 's0', code: 'missing-baseline' }),
    ]);

    const brokenSecond = `\`\`\`openui-lang\n${blockA}\n\`\`\`\n\n\`\`\`openui-lang\nroot = Card([missingRef])\n\`\`\``;
    const patchIgnoringBroken = resolveOpenUiResponseDetailed(
      brokenSecond,
      '```openui-lang\ntitle = TextContent("Panel A v3")\n```\n\n```openui-lang\nextra = TextContent("Patch")\n```',
    );
    expect(patchIgnoringBroken.usable).toBe(true);
    expect(patchIgnoringBroken.text).toContain('Panel A v3');
    expect(patchIgnoringBroken.text).not.toContain('missingRef');
    expect(patchIgnoringBroken.diagnostics).toEqual([
      expect.objectContaining({ blockKey: 's1', code: 'missing-baseline' }),
    ]);
  });

  it('documents $bindings, @Set/@Reset, and built-in functions in openuiSystemPrompt even without tools', () => {
    const prompt = openuiSystemPrompt([]);
    expect(prompt).toContain('$varName = defaultValue');
    expect(prompt).toContain('@Set');
    expect(prompt).toContain('@Reset');
    expect(prompt).toContain('## Built-in Functions');
    expect(prompt).toContain('Example 1');
    expect(prompt).not.toContain('Every response is a single Card');
  });

  it('converges openuiSystemPrompt when tools are provided without outputSchema', () => {
    const prompt = openuiSystemPrompt([
      {
        name: 'mcp__demo__list',
        description: 'List demo records',
        inputSchema: { type: 'object', properties: { filter: { type: 'string' } } },
      },
    ]);
    expect(prompt).toContain('mcp__demo__list');
    expect(prompt).toContain('Example 6');
    expect(prompt).not.toContain('Example 1');
    expect(prompt).not.toContain('→ object');
    expect(prompt).not.toContain('- mcp__demo__list: `{}`');
    expect(prompt).not.toContain('Every response is a single Card');
    expect(prompt).not.toContain('When asked about data, generate realistic/plausible data');
  });

  it('segments CommonMark outer fences, opener-line code, and unclosed EOF fences', () => {
    const outerNested = [
      '````markdown',
      '```ts',
      'const x = 1;',
      '```',
      '```openui-lang',
      'root = Card([t])',
      't = TextContent("nested")',
      '```',
      '````',
    ].join('\n');
    expect(segmentOpenUi(outerNested, false)).toEqual([{ kind: 'markdown', text: outerNested }]);

    const openerLine = '```openui-lang root = Card([t])\nt = TextContent("hi")\n```';
    expect(segmentOpenUi(openerLine, false)).toEqual([
      { kind: 'openui', text: 'root = Card([t])\nt = TextContent("hi")', blockKey: 's0' },
    ]);

    const openerOnly = '```openui-lang root = Card([t])\n```';
    expect(segmentOpenUi(openerOnly, false)).toEqual([
      { kind: 'openui', text: 'root = Card([t])', blockKey: 's0' },
    ]);

    const unclosed = 'Intro\n```openui-lang\nroot = Card([t])\nt = TextContent("eof")';
    expect(segmentOpenUi(unclosed, false)).toEqual([
      { kind: 'markdown', text: 'Intro\n' },
      { kind: 'openui', text: 'root = Card([t])\nt = TextContent("eof")', blockKey: 's0' },
    ]);

    const inlineFenceThenReal = [
      '```openui-lang title = TextContent("Updated")```',
      '',
      'Here is the updated card:',
      '',
      '```openui-lang',
      'root = Card([t])',
      't = TextContent("Real")',
      '```',
    ].join('\n');
    expect(segmentOpenUi(inlineFenceThenReal, false)).toEqual([
      {
        kind: 'markdown',
        text: '```openui-lang title = TextContent("Updated")```\n\nHere is the updated card:\n\n',
      },
      { kind: 'openui', text: 'root = Card([t])\nt = TextContent("Real")', blockKey: 's0' },
    ]);

    const tildeOuterNested = [
      '~~~markdown',
      '```openui-lang',
      'root = Card([t])',
      't = TextContent("nested")',
      '```',
      '~~~',
    ].join('\n');
    expect(segmentOpenUi(tildeOuterNested, false)).toEqual([
      { kind: 'markdown', text: tildeOuterNested },
    ]);
  });

  it('extracts declared Query and Mutation tool names and ignores unrelated strings', () => {
    const program = [
      'root = Card([hdr, txt, btn])',
      'hdr = CardHeader("Mutation(\\"fake_mut\\", {})", "Query(\\"fake_hdr\\", {}, {})")',
      'txt = TextContent("Query(\\"fake_txt\\", {}, {})")',
      'q = Query("tool_a", { status: "open" }, { rows: [] })',
      'm = Mutation("tool_b", { id: 1 })',
      'btn = Button("Run", Action([@Run(m), @Run(q)]))',
    ].join('\n');

    expect(declaredOpenUiTools(program)).toEqual(new Set(['tool_a', 'tool_b']));
    expect(declaredOpenUiTools('')).toEqual(new Set());
  });
});
