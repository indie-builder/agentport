import { mkdir, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { type AgentportClient, AgentportError, type ChatEvent, type ExternalRunStatus } from '@agentport/sdk';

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

export async function readFlexibleTextInput(opts: {
  args: readonly string[];
  flagValue?: string | undefined;
  flagName: string;
  fileOpt?: string | undefined;
  fileFlagName?: string | undefined;
  usage: string;
  allowStdinPipe?: boolean | undefined;
}): Promise<[string, string]> {
  const [first, ...rest] = opts.args;
  if (!first) throw new Error(`用法: ${opts.usage}`);
  const inline = rest.join(' ');
  const fileFlag = opts.fileFlagName ?? '--message-file';
  const provided = [
    opts.flagValue !== undefined ? opts.flagName : null,
    opts.fileOpt !== undefined ? fileFlag : null,
    inline ? '位置参数' : null,
  ].filter((x): x is string => x !== null);
  if (provided.length > 1) throw new Error(`不能同时提供 ${provided.join(' 与 ')}`);

  let content: string | undefined;
  if (opts.flagValue !== undefined) {
    content = opts.flagValue === '-' ? await Bun.stdin.text() : opts.flagValue;
  } else if (opts.fileOpt !== undefined) {
    if (opts.fileOpt === '-') {
      content = await Bun.stdin.text();
    } else {
      const file = Bun.file(opts.fileOpt);
      if (!(await file.exists())) throw new Error(`消息文件不存在: ${opts.fileOpt}`);
      content = await file.text();
    }
  } else if (inline) {
    content = inline;
  } else if (opts.allowStdinPipe && !process.stdin.isTTY) {
    content = await Bun.stdin.text();
    if (!content.trim()) throw new Error(`用法: ${opts.usage}`);
  } else {
    throw new Error(`用法: ${opts.usage}`);
  }
  if (!content.trim()) throw new Error('消息内容不能为空');
  return [first, content];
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

function resolveOutputPathInDir(dir: string, remotePath: string): string {
  const root = resolve(dir);
  const rawSegments = remotePath.replaceAll('\\', '/').replace(/^\/+/, '').split('/');
  const safeSegments: string[] = [];
  for (const seg of rawSegments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') throw new Error(`非法的产出文件路径: ${remotePath}`);
    safeSegments.push(seg);
  }
  const relPath = safeSegments.length ? join(...safeSegments) : 'output.bin';
  const target = resolve(root, relPath);
  const rel = relative(root, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error(`非法的产出文件路径: ${remotePath}`);
  return target;
}

type DownloadedOutputEntry = {
  path: string;
  outPath: string;
  bytes: number;
  contentType: string;
  filename: string | null;
};

export async function downloadRunOutputs(
  client: AgentportClient,
  runId: string,
  outputs: NonNullable<ExternalRunStatus['outputs']>,
  outDir: string,
  json: boolean,
  signal?: AbortSignal,
): Promise<DownloadedOutputEntry[]> {
  const downloaded: DownloadedOutputEntry[] = [];
  for (const item of outputs) {
    const outPath = resolveOutputPathInDir(outDir, item.path);
    const res = await client.runs.downloadOutputStream(runId, item.path, { signal });
    const bytes = await writeStreamToFile(res.stream, outPath);
    downloaded.push({ path: item.path, outPath, bytes, contentType: res.contentType, filename: res.filename });
    if (!json) errOut(`[output] 已保存 ${outPath} (${bytes} bytes, ${res.contentType})`);
  }
  return downloaded;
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

export function createRunEventRenderer(json: boolean) {
  let delta = false;
  let code = 0;
  let sawText = false;
  let sawFinished = false;
  const finish = () => {
    if (!delta) return;
    process.stdout.write('\n');
    delta = false;
  };
  const onEvent = (item: { id?: string | undefined; event: ChatEvent }) => {
    const ev = item.event;
    if (json) {
      printNdjson(item);
      if (ev.type === 'run_finished') sawFinished = true;
      if (
        ev.type === 'error' ||
        ev.type === 'run_unavailable' ||
        (ev.type === 'run_finished' && ev.status !== 'succeeded')
      )
        code = 1;
      return;
    }
    if (ev.type === 'run_started') {
      errOut(`[start] run=${ev.runId} conversation=${ev.conversationId}`);
    } else if (ev.type === 'text_delta') {
      process.stdout.write(ev.text);
      delta = true;
      sawText = true;
    } else if (ev.type === 'assistant_text') {
      sawText = true;
      if (delta) finish();
      else out(ev.text);
    } else if (ev.type === 'tool_start') {
      finish();
      errOut(`[tool:start] ${ev.name} (${ev.toolUseId})`);
    } else if (ev.type === 'tool_result') {
      const doneCount = ev.todos?.filter((t) => t.status === 'completed').length ?? 0;
      const todoInfo = ev.todos?.length ? ` (todos ${doneCount}/${ev.todos.length})` : '';
      errOut(`[tool:result] ${ev.toolUseId}${todoInfo}`);
    } else if (ev.type === 'question_requested') {
      errOut(`[question] requestId=${ev.requestId} (${ev.questions.length} questions)`);
    } else if (ev.type === 'run_warning') {
      errOut(`[warning] ${ev.message}`);
    } else if (ev.type === 'run_finished') {
      finish();
      sawFinished = true;
      const parts = [
        `status=${ev.status}`,
        ev.turns !== undefined ? `turns=${ev.turns}` : '',
        ev.costUsd !== undefined ? `costUsd=$${ev.costUsd.toFixed(4)}` : '',
        ev.error !== undefined ? `error=${ev.error}` : '',
      ].filter(Boolean);
      errOut(`[done] ${parts.join(' ')}`);
      if (ev.status !== 'succeeded') code = 1;
    } else if (ev.type === 'error' || ev.type === 'run_unavailable') {
      finish();
      errOut(`[${ev.type}] ${ev.message}`);
      code = 1;
    }
  };
  return {
    onEvent,
    finish,
    get sawText() {
      return sawText;
    },
    get sawFinished() {
      return sawFinished;
    },
    get exitCode() {
      return code;
    },
  };
}

export async function streamRunToOutput(
  stream: AsyncGenerator<{ id?: string | undefined; event: ChatEvent }>,
  json: boolean,
): Promise<number> {
  const renderer = createRunEventRenderer(json);
  for await (const item of stream) renderer.onEvent(item);
  renderer.finish();
  return renderer.exitCode;
}

export function finalizeRunWatchOutput(
  run: ExternalRunStatus,
  downloaded: readonly DownloadedOutputEntry[],
  renderer: ReturnType<typeof createRunEventRenderer>,
  json: boolean,
): number {
  renderer.finish();
  const outputs = run.outputs ?? [];
  if (json) {
    printNdjson({ type: 'summary', run, outputs, downloaded });
    return run.status === 'succeeded' ? 0 : 1;
  }
  if (!renderer.sawText && run.outputText) out(run.outputText);
  if (!renderer.sawFinished) {
    const parts = [
      `status=${run.status}`,
      run.turns !== null ? `turns=${run.turns}` : '',
      run.costUsd !== null ? `costUsd=${fmtCost(run.costUsd)}` : '',
      run.error !== null ? `error=${run.error}` : '',
    ].filter(Boolean);
    errOut(`[done] ${parts.join(' ')}`);
  }
  if (outputs.length) {
    out('\n--- outputs ---');
    const savedByPath = new Map(downloaded.map((d) => [d.path, d.outPath]));
    if (savedByPath.size > 0) {
      printTable(
        'PATH MEDIA_TYPE SIZE SAVED_TO',
        outputs.map((o) => [o.path, o.mediaType, String(o.size), savedByPath.get(o.path) ?? '-']),
      );
    } else {
      printTable(
        'PATH MEDIA_TYPE SIZE SHA256',
        outputs.map((o) => [o.path, o.mediaType, String(o.size), o.sha256]),
      );
    }
  }
  return run.status === 'succeeded' ? 0 : 1;
}
