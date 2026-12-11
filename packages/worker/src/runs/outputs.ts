import type { Stats } from 'node:fs';
import { lstat, opendir } from 'node:fs/promises';
import { join } from 'node:path';

import * as core from '@agentport/core';
import { isRecord } from '@agentport/core/record';
import { type Database, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { desc, eq } from 'drizzle-orm';

import { MESSAGES_NOT_SAVED_ERROR } from '../messages.js';
import { toHostWorkspacePath } from '../session-workspace.js';

export interface RunOutputsIdentity {
  workspacesDir: string;
  hostWorkspacesDir: string;
  slug: string;
  conversationId: string;
  runId: string;
}

export function selectedOutput(content: unknown): S.OutputRef | null {
  if (Array.isArray(content)) {
    for (const part of content) {
      const found = selectedOutput(part);
      if (found) return found;
    }
    return null;
  }
  return isRecord(content) ? (S.outputRefSchema.safeParse(content.output).data ?? null) : null;
}

export const promptWithSelectedOutput = (prompt: string, out: S.OutputRef | null) =>
  out === null
    ? prompt
    : `${prompt}\n\n用户选择了上一版交付文件作为修改对象：${join(S.OUTPUTS_CONTAINER_DIR, out.path)}\n直接在该路径上修改；未改动的文件保持原样，用户会看到新版本。`;

export const promptWithAttachments = (prompt: string, atts: readonly S.MessageAttachment[]) =>
  !atts.length
    ? prompt
    : `${prompt}\n\n用户随本轮消息提供了这些附件，已只读挂载到容器内：\n${atts
        .map(
          (a) =>
            `- ${JSON.stringify(a.filename)}：${join(S.INPUTS_CONTAINER_DIR, `${a.id}${S.attachmentExtension(a.mimeType)}`)}（${a.mimeType}，${a.size} bytes）`,
        )
        .join('\n')}\n先 Read 相关资料再分析；读取失败要明确说明。输入只读，交付写 ${S.OUTPUTS_CONTAINER_DIR}。`;

export function promptWithOpenUiAction(content: unknown, fallback: string): string {
  const isArr = Array.isArray(content);
  const textPart = (isArr ? content : [content]).find(
    (p): p is { text: string } => isRecord(p) && p.type === 'text' && typeof p.text === 'string',
  );
  // 校验后保留原始对象，避免 zod strip 契约外字段（如 params）丢上下文
  const action = isArr
    ? content.find(
        (p): p is Record<string, unknown> =>
          isRecord(p) && p.type === 'openui_action' && S.openUiActionPartSchema.safeParse(p).success,
      )
    : undefined;
  const base = textPart?.text ?? fallback;
  if (!action) return base;
  let params = action.params;
  const { context, formState, formName } = action;
  if (context !== undefined && isRecord(params) && 'context' in params && Bun.deepEquals(params.context, context)) {
    const { context: _dup, ...rest } = params;
    params = Object.keys(rest).length ? rest : undefined;
  }
  const payload = JSON.stringify({ params, context, formState, formName });
  return payload === '{}' ? base : `${base}\n\n[openui_action] ${payload}`;
}

export async function prepareRunOutputs(input: RunOutputsIdentity & { sourceRunId?: string; sourcePath?: string }) {
  const dir = await core.prepareOutputDraft({ root: input.workspacesDir, ...input });
  return { dir, hostPath: toHostWorkspacePath(input, dir) };
}

export async function lastMessageIdOfRun(db: Database, runId: string) {
  const M = schema.messages;
  const q = db.select({ id: M.id }).from(M).where(eq(M.runId, runId));
  const [row] = await q.orderBy(desc(M.createdAt), desc(M.id)).limit(1);
  if (!row) throw new Error(`run ${runId} has no persisted message boundary`);
  return row.id;
}

export const recordOutputSandboxSettlement = (id: RunOutputsIdentity, outcome: { settlement: S.ExecutionSettlement }) =>
  core.setOutputDraftBlocked(
    { root: id.workspacesDir, ...id },
    outcome.settlement.state === 'stopped' ? null : outcome.settlement.error,
  );

export async function publishRunOutputsIfSettled(
  id: RunOutputsIdentity,
  input: {
    status: S.TerminalRunStatus;
    userMessageId: string;
    afterMessageId: string | (() => Promise<string>);
    messagesWritten?: boolean;
    messageSaveError?: string;
    retrying: boolean;
    cleanupError?: string;
  },
): Promise<{ published: boolean; problem?: string }> {
  const { status, userMessageId, afterMessageId, messagesWritten, messageSaveError, retrying, cleanupError } = input;
  const storage = { root: id.workspacesDir, ...id };
  if (cleanupError !== undefined) await core.setOutputDraftBlocked(storage, cleanupError);
  if (messagesWritten === false)
    return {
      published: false,
      problem: `${MESSAGES_NOT_SAVED_ERROR}：${messageSaveError ?? '消息保存被拒绝，运行可能已由外部终止'}`,
    };
  const blocked = await core.outputDraftBlockedReason(storage);
  if (blocked !== null || retrying) {
    const problem = blocked !== null ? `容器未能确认停止，产出未发布：${blocked}` : '基础设施重试中，本轮产出未发布';
    return { published: false, problem };
  }
  const after = typeof afterMessageId === 'string' ? afterMessageId : await afterMessageId();
  await core.publishOutputSnapshot({ ...storage, status, userMessageId, afterMessageId: after });
  await core.setOutputDraftBlocked(storage, null);
  return { published: true };
}

const MAX_FORK_BYTES = 64 << 20;
const lstatOrNull = (p: string) =>
  lstat(p).catch((e: unknown) => (S.hasErrorCode(e, 'ENOENT') ? null : Promise.reject(e)));
const isRealDir = (i: Stats | null): i is Stats => i !== null && !i.isSymbolicLink() && i.isDirectory();
const isRegFile = (i: Stats | null): i is Stats => i !== null && !i.isSymbolicLink() && i.isFile() && i.nlink === 1;
const failInput = (msg: string): never => core.fail('INVALID_INPUT', msg);

export async function readForkUuidMap(
  sessionsRoot: string,
  newSessionId: string,
  wanted: ReadonlySet<string>,
): Promise<Array<{ from: string; to: string }>> {
  const projects = join(sessionsRoot, 'projects');
  const pInfo = await lstatOrNull(projects);
  if (!pInfo) return [];
  if (!isRealDir(pInfo)) failInput('fork 转写目录不是普通目录');
  let hit: { file: string; size: number } | null = null;
  const dirReader = await opendir(projects);
  try {
    let seen = 0;
    for await (const entry of dirReader) {
      if (++seen > 1_000) failInput('fork 转写项目目录超过上限');
      if (!entry.isDirectory()) continue;
      const dir = join(projects, entry.name);
      if (!isRealDir(await lstatOrNull(dir))) failInput('fork 转写目录不是普通目录');
      const cand = join(dir, `${newSessionId}.jsonl`);
      const fInfo = await lstatOrNull(cand);
      if (isRegFile(fInfo)) {
        hit = { file: cand, size: fInfo.size };
        break;
      }
    }
  } finally {
    await dirReader
      .close()
      .catch((e: unknown) => (S.hasErrorCode(e, 'ERR_DIR_CLOSED') ? undefined : Promise.reject(e)));
  }
  if (!hit) return [];
  if (hit.size > MAX_FORK_BYTES) failInput('fork 转写文件超过上限');

  const map: Array<{ from: string; to: string }> = [];
  const handleLine = (line: string) => {
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(entry) || typeof entry.uuid !== 'string' || !isRecord(entry.forkedFrom)) return;
    const from = entry.forkedFrom.messageUuid;
    if (typeof from === 'string' && wanted.has(from) && from !== entry.uuid) map.push({ from, to: entry.uuid });
    if (map.length > 100_000) failInput('fork 转写映射条数超过上限');
  };
  const [reader, dec] = [Bun.file(hit.file).stream().getReader(), new TextDecoder()];
  let [bytes, buf] = [0, ''];
  try {
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      if ((bytes += r.value.byteLength) > MAX_FORK_BYTES) failInput('fork 转写文件超过上限');
      const lines = (buf + dec.decode(r.value, { stream: true })).split('\n');
      buf = lines.pop() ?? '';
      for (const l of lines) handleLine(l.replace(/\r$/, ''));
    }
    if ((buf += dec.decode())) handleLine(buf.replace(/\r$/, ''));
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return map;
}
