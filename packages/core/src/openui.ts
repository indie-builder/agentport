import {
  errorText,
  type OpenUiToolDescriptor,
  openUiPromptOptions,
  segmentOpenUi,
} from '@agentport/shared';
import {
  createParser,
  generateSystemPrompt,
  type LibrarySpec,
  mergeStatements,
  type ParseResult,
} from '@openuidev/lang-core';
import { LRUCache } from 'lru-cache';
import spec from './generated/openui.spec.json' with { type: 'json' };

const cache = new LRUCache<string, string>({ max: 32 });
const parser = createParser(spec.schema, spec.root);
const INLINE_PREAMBLE =
  'This section defines how to embed interactive UI using `openui-lang`, a declarative UI language, alongside plain Markdown. ' +
  'Only code wrapped in a ```openui-lang ... ``` fenced block is rendered as UI — never output bare, unfenced openui-lang code. ' +
  'The Examples below show only the inner program body; whenever you output UI, always wrap it in a ```openui-lang fence. ' +
  'Reply in plain Markdown for simple questions or pure explanations. When rendering structured UI, start each fenced block with `root = Card(...)` (or emit only changed/new statements when editing an existing UI). ' +
  'If any general rule below mentions a single-Card full response or complete program output, this section takes precedence in `inlineMode` and `editMode`: keep UI inside ```openui-lang fences and emit incremental patches when editing an existing UI.';
const TOOL_EXAMPLES = [
  `Example 6 — Live data with Query, filter binding, and Mutation refresh:\n\nroot = Card([header, controls, tbl])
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

export function openuiSystemPrompt(tools: OpenUiToolDescriptor[] = []): string {
  const key = tools
    .map(
      (t) =>
        `${t.name}:${t.description}:${JSON.stringify(t.inputSchema ?? null)}:${JSON.stringify(t.outputSchema ?? null)}`,
    )
    .sort()
    .join('|');
  const cached = cache.peek(key);
  if (cached !== undefined) return cached;
  const { tools: _ignored, examples, ...options } = openUiPromptOptions();
  const library: LibrarySpec = {
    root: spec.root,
    components: spec.components,
    componentGroups: spec.componentGroups,
  };
  const prompt = generateSystemPrompt({
    library,
    promptOptions: {
      ...options,
      preamble: INLINE_PREAMBLE,
      examples,
      ...(tools.length > 0 && {
        tools: tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          outputSchema: t.outputSchema ?? { type: 'object' },
        })),
        toolExamples: TOOL_EXAMPLES,
      }),
    },
  });
  cache.set(key, prompt);
  return prompt;
}

const isUsable = (r: ParseResult) =>
  r.root !== null && r.meta.incomplete !== true && r.meta.unresolved.length === 0;
type OpenUiDiagnostic = {
  blockKey: string;
  code: 'missing-baseline' | 'merge-failed' | 'invalid-program';
  message: string;
};
const fence = (program: string) => `\`\`\`openui-lang\n${program}\n\`\`\``;

export function resolveOpenUiResponseDetailed(
  previous: string,
  response: string,
): { text: string; diagnostics: OpenUiDiagnostic[] } {
  const baseline = new Map<string, string>(
    segmentOpenUi(previous)
      .filter((s) => s.kind === 'openui')
      .map((s) => [s.blockKey ?? 's0', s.text]),
  );
  const diagnostics: OpenUiDiagnostic[] = [];
  const covered = new Set<string>();
  const parts: string[] = [];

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
      continue;
    }
    const fallback = (code: OpenUiDiagnostic['code'], message: string) => {
      diagnostics.push({ blockKey, code, message });
      parts.push(fence(patch));
    };
    if (base === undefined) {
      fallback(
        'missing-baseline',
        `UI segment ${blockKey} is not a complete program and there is no previous program to patch`,
      );
      continue;
    }
    if (parsedPatch.meta.statementCount === 0) {
      fallback(
        'invalid-program',
        `UI segment ${blockKey} contains no valid openui-lang statements; keeping the original segment`,
      );
      continue;
    }
    let merged: string;
    try {
      merged = mergeStatements(base.trim(), patch.trim(), 'root').trim();
    } catch (error) {
      fallback('merge-failed', errorText(error));
      continue;
    }
    if (merged.trim() === '' || !isUsable(parser.parse(merged))) {
      fallback(
        'invalid-program',
        `merged program for ${blockKey} does not parse; keeping the original segment`,
      );
      continue;
    }
    parts.push(fence(merged));
  }

  for (const [blockKey, program] of baseline)
    if (!covered.has(blockKey)) parts.push(fence(program.trim()));
  const kept = parts.filter((part) => part.trim() !== '');
  const text =
    kept.length <= 1
      ? (kept[0] ?? '')
      : kept
          .map((p, i) =>
            i < kept.length - 1 ? (i > 0 ? p.trimStart() : p).trimEnd() : i > 0 ? p.trimStart() : p,
          )
          .join('\n\n');
  return { text, diagnostics };
}

export const resolveOpenUiResponse = (previous: string, response: string) =>
  resolveOpenUiResponseDetailed(previous, response).text;
