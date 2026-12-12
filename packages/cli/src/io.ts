import { mkdir, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { AgentportError, type ChatEvent, type ExternalRunStatus } from '@agentport/sdk';

export const isJson = (flag: boolean) => flag || !process.stdout.isTTY;
export const out = (t: string) => void process.stdout.write(t.endsWith('\n') ? t : `${t}\n`);
export const errOut = (t: string) => void process.stderr.write(t.endsWith('\n') ? t : `${t}\n`);
export const printJson = (v: unknown) => out(JSON.stringify(v, null, 2));
export const printNdjson = (v: unknown) => out(JSON.stringify(v));
export const fmtNum = (n: number | null) => (n === null ? '-' : String(n));
export const fmtCost = (n: number | null) => (n === null ? '-' : `$${n.toFixed(4)}`);

const padDisplayEnd = (value: string, width: number): string =>
  `${value}${' '.repeat(Math.max(0, width - Bun.stringWidth(value)))}`;

export function printTable(headersSpec: string, rows: readonly (readonly string[])[]): void {
  if (!rows.length) return errOut('(无记录)');
  const headers = headersSpec.split(' ');
  const widths = headers.map((h, i) => Math.max(Bun.stringWidth(h), ...rows.map((r) => Bun.stringWidth(r[i] ?? ''))));
  const fmt = (cells: readonly string[]) => cells.map((c, i) => padDisplayEnd(c, widths[i] ?? 0)).join('  ');
  out(fmt(headers));
  out(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const row of rows) out(fmt(row));
}

function printKv(entries: Record<string, string>): void {
  const pairs = Object.entries(entries);
  const maxKey = Math.max(0, ...pairs.map(([k]) => Bun.stringWidth(k)));
  for (const [k, v] of pairs) out(`${padDisplayEnd(`${k}:`, maxKey + 2)}${v}`);
}

export function printError(err: unknown, jsonMode: boolean): void {
  if (!(err instanceof AgentportError)) {
    const message = err instanceof Error ? err.message : String(err);
    return errOut(jsonMode ? JSON.stringify({ error: { message } }) : `Error: ${message}`);
  }
  if (jsonMode) {
    const { code, status, message, retryable, requestId, hint, path, resource, resourceId, errors } = err;
    return errOut(
      JSON.stringify({
        error: { code, status, message, retryable, requestId, hint, path, resource, resourceId, errors },
      }),
    );
  }
  errOut(`Error [${err.code}] (HTTP ${err.status}): ${err.message}`);
  if (err.requestId) errOut(`  requestId: ${err.requestId}`);
  if (err.path) errOut(`  path: ${err.path}`);
  if (err.resource) errOut(`  resource: ${err.resource}${err.resourceId ? ` (${err.resourceId})` : ''}`);
  for (const item of err.errors ?? []) errOut(`  - ${item.path}: ${item.message}`);
  if (err.hint) errOut(`  hint: ${err.hint}`);
}

export function outPage<T>(
  page: { items: readonly T[]; nextCursor: string | null },
  json: boolean,
  headers: string,
  row: (item: T) => readonly string[],
): void {
  if (json) return printJson(page);
  printTable(headers, page.items.map(row));
  if (page.nextCursor) errOut(`nextCursor: ${page.nextCursor}`);
}

export const outKv = (data: unknown, json: boolean, kv: Record<string, string>) =>
  json ? printJson(data) : printKv(kv);

export function printRunDetail(run: ExternalRunStatus, json: boolean): void {
  if (json) return printJson(run);
  const { id, agentId, conversationId, status, trigger, turns, costUsd, createdAt, endedAt, error } = run;
  printKv({
    id,
    agentId,
    conversationId,
    status,
    trigger,
    turns: fmtNum(turns),
    costUsd: fmtCost(costUsd),
    createdAt,
    endedAt: endedAt ?? '-',
    ...(error !== null ? { error } : {}),
  });
  if (run.outputText) out(`\n--- outputText ---\n${run.outputText}`);
  if (run.outputs) {
    out('\n--- outputs ---');
    printTable(
      'PATH MEDIA_TYPE SIZE SHA256',
      run.outputs.map((o) => [o.path, o.mediaType, String(o.size), o.sha256]),
    );
  }
  if (run.messages) {
    out('\n--- messages ---');
    printTable(
      'ID ROLE CREATED TEXT',
      run.messages.map((m) => [m.id, m.role, m.createdAt, (m.text ?? '').replace(/\s+/g, ' ').slice(0, 80)]),
    );
  }
}

export async function readMessageInput(
  args: readonly string[],
  messageFile: string | undefined,
  usage: string,
): Promise<[string, string]> {
  const [first, ...rest] = args;
  if (!first) throw new Error(`用法: ${usage}`);
  const inline = rest.join(' ');
  if (messageFile !== undefined) {
    if (inline) throw new Error('不能同时提供位置参数 <message> 与 --message-file');
    let content: string;
    if (messageFile === '-') {
      content = await Bun.stdin.text();
    } else {
      const file = Bun.file(messageFile);
      if (!(await file.exists())) throw new Error(`消息文件不存在: ${messageFile}`);
      content = await file.text();
    }
    if (!content.trim()) throw new Error('消息内容不能为空');
    return [first, content];
  }
  if (!inline) throw new Error(`用法: ${usage}`);
  return [first, inline];
}

export async function resolveDownloadTarget(
  outOpt: string | undefined,
  filename: string | null,
  remotePath: string,
): Promise<string> {
  const fallbackName = basename(filename || remotePath).replace(/^\.+$/, '') || 'output.bin';
  if (!outOpt) return fallbackName;
  try {
    if ((await stat(outOpt)).isDirectory()) return join(outOpt, fallbackName);
  } catch {
    // destination does not exist yet
  }
  return outOpt;
}

export async function writeStreamToStdout(stream: ReadableStream<Uint8Array>): Promise<void> {
  for await (const chunk of stream) {
    if (!chunk.byteLength) continue;
    if (!process.stdout.write(chunk)) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}

export async function writeStreamToFile(stream: ReadableStream<Uint8Array>, outPath: string): Promise<number> {
  await mkdir(dirname(outPath), { recursive: true });
  const writer = Bun.file(outPath).writer();
  let bytes = 0;
  try {
    for await (const chunk of stream) {
      if (!chunk.byteLength) continue;
      bytes += chunk.byteLength;
      await writer.write(chunk);
    }
    await writer.end();
  } catch (err) {
    await Promise.resolve(writer.end()).catch(() => undefined);
    throw err;
  }
  return bytes;
}

export async function streamRunToOutput(
  stream: AsyncGenerator<{ id?: string | undefined; event: ChatEvent }>,
  json: boolean,
): Promise<number> {
  let delta = false;
  let code = 0;
  const endDelta = () => {
    if (!delta) return;
    process.stdout.write('\n');
    delta = false;
  };
  for await (const item of stream) {
    const ev = item.event;
    if (json) {
      printNdjson(item);
      if (
        ev.type === 'error' ||
        ev.type === 'run_unavailable' ||
        (ev.type === 'run_finished' && ev.status !== 'succeeded')
      )
        code = 1;
      continue;
    }
    if (ev.type === 'text_delta') {
      process.stdout.write(ev.text);
      delta = true;
    } else if (ev.type === 'assistant_text') {
      if (delta) endDelta();
      else out(ev.text);
    } else if (ev.type === 'tool_start') {
      endDelta();
      errOut(`[tool:start] ${ev.name} (${ev.toolUseId})`);
    } else if (ev.type === 'tool_result') errOut(`[tool:result] ${ev.toolUseId}`);
    else if (ev.type === 'question_requested')
      errOut(`[question] requestId=${ev.requestId} (${ev.questions.length} questions)`);
    else if (ev.type === 'run_warning') errOut(`[warning] ${ev.message}`);
    else if (ev.type === 'run_finished') {
      endDelta();
      const parts = [
        `status=${ev.status}`,
        ev.turns !== undefined ? `turns=${ev.turns}` : '',
        ev.costUsd !== undefined ? `costUsd=$${ev.costUsd.toFixed(4)}` : '',
        ev.error !== undefined ? `error=${ev.error}` : '',
      ].filter(Boolean);
      errOut(`[done] ${parts.join(' ')}`);
      if (ev.status !== 'succeeded') code = 1;
    } else if (ev.type === 'error' || ev.type === 'run_unavailable') {
      endDelta();
      errOut(`[${ev.type}] ${ev.message}`);
      code = 1;
    }
  }
  return code;
}
