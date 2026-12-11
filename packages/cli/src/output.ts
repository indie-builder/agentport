import { AgentportError } from '@agentport/sdk';

export function isJsonOutput(jsonFlag: boolean): boolean {
  return jsonFlag || !process.stdout.isTTY;
}

export function writeStdout(text: string): void {
  process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
}

export function writeStdoutRaw(text: string): void {
  process.stdout.write(text);
}

export function writeStderr(text: string): void {
  process.stderr.write(text.endsWith('\n') ? text : `${text}\n`);
}

export function printJson(value: unknown): void {
  writeStdout(JSON.stringify(value, null, 2));
}

export function printNdjson(value: unknown): void {
  writeStdout(JSON.stringify(value));
}

export function printTable(headers: readonly string[], rows: readonly (readonly string[])[]): void {
  if (rows.length === 0) {
    writeStderr('(无记录)');
    return;
  }
  const widths = headers.map((h, col) => Math.max(h.length, ...rows.map((r) => (r[col] ?? '').length)));
  const formatRow = (cells: readonly string[]) => cells.map((cell, col) => cell.padEnd(widths[col] ?? 0)).join('  ');

  writeStdout(formatRow(headers));
  writeStdout(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const row of rows) {
    writeStdout(formatRow(row));
  }
}

export function printKeyValues(entries: readonly (readonly [string, string])[]): void {
  const maxKey = Math.max(0, ...entries.map(([k]) => k.length));
  for (const [key, value] of entries) {
    writeStdout(`${`${key}:`.padEnd(maxKey + 2)}${value}`);
  }
}

export function printError(err: unknown, jsonMode: boolean): void {
  if (err instanceof AgentportError) {
    if (jsonMode) {
      writeStderr(
        JSON.stringify({
          error: {
            code: err.code,
            status: err.status,
            message: err.message,
            retryable: err.retryable,
            requestId: err.requestId,
            ...(err.hint !== undefined ? { hint: err.hint } : {}),
            ...(err.path !== undefined ? { path: err.path } : {}),
            ...(err.resource !== undefined ? { resource: err.resource } : {}),
            ...(err.resourceId !== undefined ? { resourceId: err.resourceId } : {}),
            ...(err.errors !== undefined ? { errors: err.errors } : {}),
          },
        }),
      );
      return;
    }
    writeStderr(`Error [${err.code}] (HTTP ${err.status}): ${err.message}`);
    if (err.requestId) writeStderr(`  requestId: ${err.requestId}`);
    if (err.path) writeStderr(`  path: ${err.path}`);
    if (err.resource) writeStderr(`  resource: ${err.resource}${err.resourceId ? ` (${err.resourceId})` : ''}`);
    if (err.errors?.length) {
      for (const item of err.errors) {
        writeStderr(`  - ${item.path}: ${item.message}`);
      }
    }
    if (err.hint) writeStderr(`  hint: ${err.hint}`);
    return;
  }

  const message = err instanceof Error ? err.message : String(err);
  if (jsonMode) {
    writeStderr(JSON.stringify({ error: { message } }));
    return;
  }
  writeStderr(`Error: ${message}`);
}
