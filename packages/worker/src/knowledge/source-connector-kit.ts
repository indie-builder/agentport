import TurndownService from 'turndown';
import {
  type FetchOptions,
  fetchChecked,
  readBytesCapped,
  rethrowAuth,
  SourceItemError,
} from './source-http.js';
import type { SourceFailure } from './source-types.js';
import { failureOf, isAbort, paginateCursor } from './source-utils.js';

export function requireNonEmpty(value: string | undefined, message: string): string {
  const trimmed = value?.trim() ?? '';
  if (!trimmed) throw new Error(message);
  return trimmed;
}

export async function guardSourceItem<T>(
  failures: SourceFailure[],
  externalId: string,
  title: string,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
  retryable = true,
): Promise<T | undefined> {
  try {
    return await fn();
  } catch (err) {
    rethrowAuth(err);
    if (isAbort(err, signal)) throw err;
    failures.push(failureOf(externalId, title, err, retryable));
    return undefined;
  }
}

export async function downloadValidatedBinary(options: {
  url: string;
  fetchOptions: FetchOptions;
  label: string;
  emptyError?: Error;
  expectedSize?: number | undefined;
  sizeMismatchError?: (actual: number, expected: number) => Error;
  inspectResponse?: (response: Response) => Promise<void> | void;
}): Promise<{ bytes: Buffer; contentType: string | null; response: Response }> {
  const response = await fetchChecked(options.url, options.fetchOptions);
  const contentType = response.headers.get('content-type');
  const bytes = await readBytesCapped(response, options.label);
  await options.inspectResponse?.(response);
  if (options.emptyError && bytes.length === 0) {
    throw options.emptyError;
  }
  if (options.expectedSize !== undefined && bytes.length !== options.expectedSize) {
    throw (
      options.sizeMismatchError?.(bytes.length, options.expectedSize) ??
      new SourceItemError(
        `${options.label} downloaded ${bytes.length} bytes, expected ${options.expectedSize}`,
        'fetch_failed',
        true,
      )
    );
  }
  return { bytes, contentType, response };
}

export async function paginateHasMore<T>(options: {
  label: string;
  cursorName?: string;
  firstPageOnly?: boolean;
  allowEmptyWithMore?: boolean;
  emptyWithMoreError?: () => Error;
  fetchPage: (
    cursor: string,
    context: { page: number; collected: readonly T[] },
  ) => Promise<{
    items: readonly T[];
    hasMore: boolean;
    next?: string | undefined;
  }>;
}): Promise<T[]> {
  return paginateCursor<T>({
    label: options.label,
    cursorName: options.cursorName ?? 'cursor',
    initialCursor: '',
    fetchPage: async (cursor, context) => {
      const page = await options.fetchPage(cursor, context);
      if (!options.allowEmptyWithMore && page.items.length === 0 && page.hasMore) {
        throw (
          options.emptyWithMoreError?.() ??
          new Error(`${options.label} returned an empty page while more pages remained`)
        );
      }
      if (options.firstPageOnly || !page.hasMore) {
        return { items: page.items, hasMore: false };
      }
      const next = page.next?.trim() ?? '';
      return { items: page.items, ...(next ? { next } : {}), hasMore: true };
    },
  });
}

export function renderMarkdownTable(
  rows: readonly (readonly string[])[],
  options?: { escapeCells?: boolean },
): string {
  const columns = rows.reduce((max, row) => Math.max(max, row.length), 0);
  if (columns === 0) return '';
  const formatCell = (value: string): string =>
    options?.escapeCells ? value.replace(/\r?\n/g, '<br>').replace(/\|/g, '\\|') : value;
  const formatRow = (row: readonly string[]): string =>
    `| ${Array.from({ length: columns }, (_, index) => formatCell(row[index] ?? '')).join(' | ')} |`;
  const lines = [formatRow(rows[0] ?? []), formatRow(Array.from({ length: columns }, () => '---'))];
  for (const row of rows.slice(1)) lines.push(formatRow(row));
  return lines.join('\n');
}

export function wrapInlineStyle(
  text: string,
  style: {
    code?: boolean | undefined;
    bold?: boolean | undefined;
    italic?: boolean | undefined;
    strike?: boolean | undefined;
  },
): string {
  let result = text;
  if (style.code) result = `\`${result}\``;
  if (style.bold) result = `**${result}**`;
  if (style.italic) result = `*${result}*`;
  if (style.strike) result = `~~${result}~~`;
  return result;
}

export function createHtmlToMarkdown(): (input: string) => string {
  const turndown = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
    emDelimiter: '*',
    strongDelimiter: '**',
  });
  turndown.remove(['script', 'style', 'noscript', 'iframe', 'form']);
  return (input: string) =>
    turndown
      .turndown(input)
      .split('\n')
      .map((line) => line.replace(/[ \t]+/g, ' ').trimEnd())
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
}
