import { errorText, segmentOpenUi } from '@agentport/shared';
import { createParser, mergeStatements, type ParseResult } from '@openuidev/lang-core';
import librarySpec from './generated/openui.spec.json' with { type: 'json' };

const parser = createParser(librarySpec.schema, librarySpec.root);

const isUsable = (result: ParseResult) =>
  result.root !== null && result.meta.incomplete !== true && result.meta.unresolved.length === 0;

interface OpenUiDiagnostic {
  blockKey: string;
  code: 'missing-baseline' | 'merge-failed' | 'invalid-program';
  message: string;
}

const fence = (program: string) => `\`\`\`openui-lang\n${program}\n\`\`\``;

export function resolveOpenUiResponseDetailed(
  previous: string,
  response: string,
): { text: string; diagnostics: OpenUiDiagnostic[] } {
  const baseline = new Map<string, string>(
    segmentOpenUi(previous)
      .filter((segment) => segment.kind === 'openui')
      .map((segment) => [segment.blockKey ?? 's0', segment.text]),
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
    if (
      isUsable(parsedPatch) &&
      !parsedPatch.meta.errors.some((error) => error.code === 'no-root')
    ) {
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

  for (const [blockKey, program] of baseline) {
    if (!covered.has(blockKey)) parts.push(fence(program.trim()));
  }

  const kept = parts.filter((part) => part.trim() !== '');
  const text =
    kept.length <= 1
      ? (kept[0] ?? '')
      : kept
          .map((part, i) => {
            let value = i > 0 ? part.trimStart() : part;
            if (i < kept.length - 1) value = value.trimEnd();
            return value;
          })
          .join('\n\n');
  return { text, diagnostics };
}

export const resolveOpenUiResponse = (previous: string, response: string): string =>
  resolveOpenUiResponseDetailed(previous, response).text;
