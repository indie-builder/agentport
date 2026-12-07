import { errorText, type OpenUiToolDescriptor, segmentOpenUi } from '@agentport/shared';
import { openUiPromptOptions } from '@agentport/shared/openui';
import {
  createParser,
  evaluate,
  type EvaluationContext,
  generateSystemPrompt,
  mergeStatements,
  type ParseResult,
  type ToolSpec,
} from '@openuidev/lang-core';
import { LRUCache } from 'lru-cache';

import spec from './generated/openui.spec.json' with { type: 'json' };

const promptCache = new LRUCache<string, string>({ max: 32 });
const parser = createParser(spec.schema, spec.root);

const INLINE_PREAMBLE = [
  'This section defines how to embed interactive UI using `openui-lang`, a declarative UI language, alongside plain Markdown.',
  'Only code wrapped in a ```openui-lang ... ``` fenced block is rendered as UI — never output bare, unfenced openui-lang code.',
  'The Examples below show only the inner program body; whenever you output UI, always wrap it in a ```openui-lang fence.',
  'Reply in plain Markdown for simple questions or pure explanations. When rendering structured UI, start each fenced block with `root = Card(...)` (or emit only changed/new statements when editing an existing UI).',
  'If any general rule below mentions a single-Card full response or complete program output, this section takes precedence in `inlineMode` and `editMode`: keep UI inside ```openui-lang fences and emit incremental patches when editing an existing UI.',
].join(' ');

const TOOL_EXAMPLES = [
  `Example 6 — Live data with Query, filter binding, and Mutation refresh:\n\n${[
    'root = Card([header, controls, tbl])',
    '$status = "open"',
    '$newTitle = ""',
    'tickets = Query("mcp__support__list_tickets", { status: $status }, { rows: [{ title: "Sample ticket", status: "open" }] })',
    'createTicket = Mutation("mcp__support__create_ticket", { title: $newTitle, status: $status })',
    'header = CardHeader("Tickets", "Live query with filter and creation")',
    'controls = Form("ticket-controls", formBtns, [statusField, titleField])',
    'statusField = FormControl("Status", Select("status", [stOpen, stClosed], null, null, $status))',
    'stOpen = SelectItem("open", "Open")',
    'stClosed = SelectItem("closed", "Closed")',
    'titleField = FormControl("New Ticket", Input("title", "Enter title", "text", { required: true }, $newTitle))',
    'formBtns = Buttons([createBtn, refreshBtn], "row")',
    'createBtn = Button("Create", Action([@Run(createTicket), @Run(tickets), @Reset($newTitle)]), "primary")',
    'refreshBtn = Button("Refresh", Action([@Run(tickets)]), "secondary")',
    'tbl = Table([Col("Title", tickets.rows.title, "string"), Col("Status", tickets.rows.status, "string")])',
  ].join('\n')}`,
];

/** lang-core@1.2.0 .d.mts marks outputSchema required while runtime checks `if (t.outputSchema)`. */
const toToolSpec = (t: OpenUiToolDescriptor): ToolSpec =>
  ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    ...(t.outputSchema === undefined ? {} : { outputSchema: t.outputSchema }),
  }) as ToolSpec;

export function openuiSystemPrompt(tools: OpenUiToolDescriptor[] = []): string {
  const key = tools
    .map(
      (t) =>
        `${t.name}:${t.description}:${JSON.stringify(t.inputSchema ?? null)}:${JSON.stringify(t.outputSchema ?? null)}`,
    )
    .sort()
    .join('|');
  const cached = promptCache.peek(key);
  if (cached !== undefined) return cached;

  const { tools: _ignored, examples, additionalRules, ...options } = openUiPromptOptions();
  const hasTools = tools.length > 0;
  const prompt = generateSystemPrompt({
    library: {
      root: spec.root,
      components: spec.components,
      componentGroups: spec.componentGroups,
    },
    promptOptions: {
      ...options,
      bindings: true,
      builtinFunctions: true,
      preamble: INLINE_PREAMBLE,
      examples: hasTools ? [] : examples,
      additionalRules: additionalRules.filter(
        (rule) =>
          !rule.includes('Every response is a single Card') &&
          !(hasTools && rule.includes('When asked about data, generate realistic/plausible data')),
      ),
      ...(hasTools ? { tools: tools.map(toToolSpec), toolExamples: TOOL_EXAMPLES } : {}),
    },
  });
  promptCache.set(key, prompt);
  return prompt;
}

export function declaredOpenUiTools(program: string): ReadonlySet<string> {
  const trimmed = program.trim();
  if (trimmed === '') return new Set();
  const parsed = parser.parse(trimmed);
  const ctx: EvaluationContext = {
    getState: (name) => parsed.stateDeclarations[name] ?? null,
    resolveRef: () => null,
  };
  const tools = new Set<string>();
  for (const stmt of [...parsed.queryStatements, ...parsed.mutationStatements]) {
    if (stmt.toolAST === null) continue;
    const val = stmt.toolAST.k === 'Str' ? stmt.toolAST.v : evaluate(stmt.toolAST, ctx);
    if (typeof val === 'string' && val !== '') tools.add(val);
  }
  return tools;
}

const isUsable = (r: ParseResult) => r.root !== null && r.meta.incomplete !== true && r.meta.unresolved.length === 0;
const parsesUsable = (p: string) => p.trim() !== '' && isUsable(parser.parse(p));
const fence = (p: string) => `\`\`\`openui-lang\n${p}\n\`\`\``;

interface OpenUiDiagnostic {
  blockKey: string;
  code: 'missing-baseline' | 'merge-failed' | 'invalid-program';
  message: string;
}

export function resolveOpenUiResponseDetailed(
  previous: string,
  response: string,
): { text: string; diagnostics: OpenUiDiagnostic[]; usable: boolean } {
  const baseline = new Map(
    segmentOpenUi(previous)
      .filter((s) => s.kind === 'openui' && parsesUsable(s.text))
      .map((s) => [s.blockKey ?? 's0', s.text] as const),
  );
  const diagnostics: OpenUiDiagnostic[] = [];
  const covered = new Set<string>();
  const parts: string[] = [];
  let hasPatched = false;
  let usableBlockCount = 0;

  const preserve = (blockKey: string, base: string, code: OpenUiDiagnostic['code'], msg: string) => {
    diagnostics.push({ blockKey, code, message: msg });
    parts.push(fence(base.trim()));
    usableBlockCount += 1;
    hasPatched = true;
  };

  for (const segment of segmentOpenUi(response)) {
    if (segment.kind === 'markdown') {
      parts.push(segment.text);
      continue;
    }
    const blockKey = segment.blockKey ?? 's0';
    const patch = segment.text;
    covered.add(blockKey);
    if (patch.trim() === '') continue;

    const base = baseline.get(blockKey);
    const parsedPatch = parser.parse(patch);
    if (isUsable(parsedPatch) && !parsedPatch.meta.errors.some((e) => e.code === 'no-root')) {
      parts.push(fence(patch));
      usableBlockCount += 1;
      continue;
    }
    if (base === undefined) {
      diagnostics.push({
        blockKey,
        code: 'missing-baseline',
        message: `UI segment ${blockKey} is not a complete program and there is no previous program to patch`,
      });
      parts.push(fence(patch));
      continue;
    }
    if (parsedPatch.meta.statementCount === 0) {
      preserve(
        blockKey,
        base,
        'invalid-program',
        `UI segment ${blockKey} contains no valid openui-lang statements; preserving previous valid UI segment`,
      );
      continue;
    }
    let merged: string;
    try {
      merged = mergeStatements(base.trim(), patch.trim(), 'root').trim();
    } catch (error) {
      preserve(blockKey, base, 'merge-failed', errorText(error));
      continue;
    }
    if (!parsesUsable(merged)) {
      preserve(
        blockKey,
        base,
        'invalid-program',
        `merged program for ${blockKey} does not parse; preserving previous valid UI segment`,
      );
      continue;
    }
    parts.push(fence(merged));
    usableBlockCount += 1;
    hasPatched = true;
  }

  if (hasPatched) {
    for (const [key, program] of baseline) {
      if (!covered.has(key)) parts.push(fence(program.trim()));
    }
  }
  const kept = parts.filter((p) => p.trim() !== '');
  const text =
    kept.length <= 1
      ? (kept[0] ?? '')
      : kept
          .map((p, i) => (i > 0 ? p.trimStart() : p))
          .map((p, i) => (i < kept.length - 1 ? p.trimEnd() : p))
          .join('\n\n');
  return { text, diagnostics, usable: usableBlockCount > 0 };
}

export function resolveOpenUiResponse(previous: string, response: string): string {
  return resolveOpenUiResponseDetailed(previous, response).text;
}
