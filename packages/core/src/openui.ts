import { createRequire } from 'node:module';

import { errorText, type OpenUiToolDescriptor, segmentOpenUi } from '@agentport/shared';
import { openUiPromptOptions } from '@agentport/shared/openui';
import type * as Lang from '@openuidev/lang-core';
import { LRUCache } from 'lru-cache';

type OpenUiSpec = {
  root: string;
  schema: Lang.LibraryJSONSchema;
  components: Lang.LibrarySpec['components'];
  componentGroups: NonNullable<Lang.LibrarySpec['componentGroups']>;
};

const requireFromHere = createRequire(import.meta.url);
let langMod: typeof Lang | undefined;
let specCache: OpenUiSpec | undefined;
let parserCache: ReturnType<typeof Lang.createParser> | undefined;

const loadLang = (): typeof Lang => (langMod ??= requireFromHere('@openuidev/lang-core') as typeof Lang);
const loadSpec = (): OpenUiSpec => (specCache ??= requireFromHere('./generated/openui.spec.json') as OpenUiSpec);
const loadParser = (): ReturnType<typeof Lang.createParser> => {
  if (!parserCache) {
    const spec = loadSpec();
    parserCache = loadLang().createParser(spec.schema, spec.root);
  }
  return parserCache;
};

export const extractToolResult: typeof Lang.extractToolResult = (...args) => loadLang().extractToolResult(...args);

const promptCache = new LRUCache<string, string>({ max: 32 });
const INLINE_PREAMBLE =
  'This section defines how to embed interactive UI using `openui-lang`, a declarative UI language, alongside plain Markdown. Only code wrapped in a ```openui-lang ... ``` fenced block is rendered as UI — never output bare, unfenced openui-lang code. The Examples below show only the inner program body; whenever you output UI, always wrap it in a ```openui-lang fence. Reply in plain Markdown for simple questions or pure explanations. When rendering structured UI, start each fenced block with `root = Card(...)` (or emit only changed/new statements when editing an existing UI). If any general rule below mentions a single-Card full response or complete program output, this section takes precedence in `inlineMode` and `editMode`: keep UI inside ```openui-lang fences and emit incremental patches when editing an existing UI.';
const TOOL_EXAMPLES = [
  `Example 6 — Live data with Query, filter binding, and Mutation refresh:

root = Card([header, controls, tbl])
$status = "open"
$newTitle = ""
tickets = Query("mcp__support__list_tickets", { status: $status }, { rows: [{ title: "Sample ticket", status: "open" }] })
createTicket = Mutation("mcp__support__create_ticket", { title: $newTitle, status: $status })
header = CardHeader("Tickets", "Live query with filter and creation")
controls = Form("ticket-controls", formBtns, [statusField, titleField])
statusField = FormControl("Status", Select("status", [stOpen, stClosed], null, null, $status))
stOpen = SelectItem("open", "Open")
stClosed = SelectItem("closed", "Closed")
titleField = FormControl("New Ticket", Input("title", "Enter title", "text", { required: true }, $newTitle))
formBtns = Buttons([createBtn, refreshBtn], "row")
createBtn = Button("Create", Action([@Run(createTicket), @Run(tickets), @Reset($newTitle)]), "primary")
refreshBtn = Button("Refresh", Action([@Run(tickets)]), "secondary")
tbl = Table([Col("Title", tickets.rows.title, "string"), Col("Status", tickets.rows.status, "string")])`,
];

/** lang-core@1.3.0 .d.mts marks outputSchema required while runtime checks `if (t.outputSchema)`. */
const toToolSpec = ({ name, description, inputSchema, outputSchema }: OpenUiToolDescriptor): Lang.ToolSpec =>
  ({ name, description, inputSchema, ...(outputSchema !== undefined && { outputSchema }) }) as Lang.ToolSpec;

export function openuiSystemPrompt(tools: OpenUiToolDescriptor[] = []): string {
  const key = tools
    .map(
      (t) =>
        `${t.name}:${t.description}:${JSON.stringify(t.inputSchema ?? null)}:${JSON.stringify(t.outputSchema ?? null)}`,
    )
    .join('|');
  const cached = promptCache.peek(key);
  if (cached !== undefined) return cached;
  const { tools: _ignored, examples, additionalRules, ...options } = openUiPromptOptions();
  const hasTools = tools.length > 0;
  const spec = loadSpec();
  const prompt = loadLang().generateSystemPrompt({
    library: { root: spec.root, components: spec.components, componentGroups: spec.componentGroups },
    promptOptions: {
      ...options,
      bindings: true,
      builtinFunctions: true,
      preamble: INLINE_PREAMBLE,
      examples,
      additionalRules: additionalRules.filter(
        (r) =>
          !r.includes('Every response is a single Card') &&
          !(hasTools && r.includes('When asked about data, generate realistic/plausible data')),
      ),
      ...(hasTools ? { tools: tools.map(toToolSpec), toolExamples: TOOL_EXAMPLES } : {}),
    },
  });
  promptCache.set(key, prompt);
  return prompt;
}

export function declaredOpenUiTools(program: string): ReadonlySet<string> {
  const trimmed = program.trim();
  if (!trimmed) return new Set();
  const lang = loadLang();
  const parsed = loadParser().parse(trimmed);
  const ctx = { getState: (name: string) => parsed.stateDeclarations[name] ?? null, resolveRef: () => null };
  const tools = new Set<string>();
  for (const stmt of [...parsed.queryStatements, ...parsed.mutationStatements]) {
    if (!stmt.toolAST) continue;
    const val = stmt.toolAST.k === 'Str' ? stmt.toolAST.v : lang.evaluate(stmt.toolAST, ctx);
    if (typeof val === 'string' && val) tools.add(val);
  }
  return tools;
}

const isCompleteProgram = (r: Lang.ParseResult) =>
  (r.root !== null || r.rootExpression != null) &&
  !r.meta.incomplete &&
  !r.meta.unresolved.length &&
  !r.meta.errors.some((e) => e.code === 'no-root');
const fence = (p: string) => `\`\`\`openui-lang\n${p}\n\`\`\``;
type DiagCode = 'missing-baseline' | 'merge-failed' | 'invalid-program' | 'validation-error';

export function resolveOpenUiResponseDetailed(previous: string, response: string) {
  const lang = loadLang();
  const parser = loadParser();
  const baseline = new Map(
    segmentOpenUi(previous)
      .filter((s) => s.kind === 'openui' && s.text.trim() !== '' && isCompleteProgram(parser.parse(s.text)))
      .map((s) => [s.blockKey ?? 's0', s.text.trim()] as const),
  );
  const diagnostics: Array<{ blockKey: string; code: DiagCode; message: string }> = [];
  const covered = new Set<string>();
  const parts: string[] = [];
  let [hasPatched, usableBlockCount] = [false, 0];

  const pushValidation = (blockKey: string, errors: Lang.ParseResult['meta']['errors']) => {
    for (const err of errors)
      if (err.severity !== 'warning')
        diagnostics.push({ blockKey, code: 'validation-error', message: `[${err.code}] ${err.message}` });
  };
  const preserve = (blockKey: string, base: string, code: DiagCode, message: string) => {
    diagnostics.push({ blockKey, code, message });
    parts.push(fence(base));
    usableBlockCount += 1;
    hasPatched = true;
  };
  const keepPrev = (blockKey: string, base: string, reason: string) =>
    preserve(blockKey, base, 'invalid-program', `${reason}; preserving previous valid UI segment`);

  for (const segment of segmentOpenUi(response)) {
    if (segment.kind === 'markdown') {
      parts.push(segment.text);
      continue;
    }
    const [blockKey, patch] = [segment.blockKey ?? 's0', segment.text.trim()];
    if (!patch) continue;
    covered.add(blockKey);
    const [base, parsedPatch] = [baseline.get(blockKey), parser.parse(segment.text)];
    if (isCompleteProgram(parsedPatch)) {
      pushValidation(blockKey, parsedPatch.meta.errors);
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
    const patchStmts = parsedPatch.meta.statementCount ? lang.split(lang.tokenize(patch)) : null;
    const hasExplicitRoot = patchStmts?.some((s) => s.id === 'root') ?? false;
    if (!patchStmts) {
      keepPrev(blockKey, base, `UI segment ${blockKey} contains no valid openui-lang statements`);
      continue;
    }
    if (hasExplicitRoot && !parsedPatch.meta.unresolved.length) {
      keepPrev(blockKey, base, `UI segment ${blockKey} declares root but is not a valid program`);
      continue;
    }
    let merged: string;
    try {
      merged = lang.mergeStatements(base, patch, 'root').trim();
    } catch (error) {
      preserve(blockKey, base, 'merge-failed', errorText(error));
      continue;
    }
    const parsedMerged = parser.parse(merged);
    if (!isCompleteProgram(parsedMerged)) {
      keepPrev(blockKey, base, `merged program for ${blockKey} does not parse`);
      continue;
    }
    if (hasExplicitRoot) {
      const mergedIds = new Set(lang.split(lang.tokenize(merged)).map((s) => s.id));
      if (
        patchStmts.some((s) => s.id !== 'root' && lang.parseExpression(s.tokens).k !== 'Null' && !mergedIds.has(s.id))
      ) {
        keepPrev(blockKey, base, `UI segment ${blockKey} declares root with unreachable statements`);
        continue;
      }
    }
    pushValidation(blockKey, parsedMerged.meta.errors);
    parts.push(fence(merged));
    usableBlockCount += 1;
    hasPatched = true;
  }
  if (hasPatched) for (const [key, program] of baseline) if (!covered.has(key)) parts.push(fence(program));
  const kept = parts.filter((p) => p.trim() !== '');
  const text =
    kept.length <= 1
      ? (kept[0] ?? '')
      : kept.map((p, i) => (i < kept.length - 1 ? (i > 0 ? p.trim() : p.trimEnd()) : p.trimStart())).join('\n\n');
  return { text, diagnostics, usable: usableBlockCount > 0 };
}
