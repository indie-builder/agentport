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
  if (!isRecord(content)) return null;
  const parsed = S.outputRefSchema.safeParse(content.output);
  return parsed.success ? parsed.data : null;
}

export const promptWithSelectedOutput = (prompt: string, out: S.OutputRef | null) =>
  out === null
    ? prompt
    : [
        prompt,
        '',
        `用户选择了上一版交付文件作为修改对象：${join(S.OUTPUTS_CONTAINER_DIR, out.path)}`,
        '直接在该路径上修改；未改动的文件保持原样，用户会看到新版本。',
      ].join('\n');

export const promptWithAttachments = (prompt: string, atts: readonly S.MessageAttachment[]) =>
  !atts.length
    ? prompt
    : [
        prompt,
        '',
        '用户随本轮消息提供了这些附件，已只读挂载到容器内：',
        ...atts.map(
          (a) =>
            `- ${JSON.stringify(a.filename)}：${join(S.INPUTS_CONTAINER_DIR, `${a.id}${S.attachmentExtension(a.mimeType)}`)}（${a.mimeType}，${a.size} bytes）`,
        ),
        `先 Read 相关资料再分析；读取失败要明确说明。输入只读，交付写 ${S.OUTPUTS_CONTAINER_DIR}。`,
      ].join('\n');

export function promptWithOpenUiAction(content: unknown, fallback: string): string {
  let text: string | null = null;
  let action: Record<string, unknown> | null = null;
  if (Array.isArray(content)) {
    for (const p of content) {
      if (!isRecord(p)) continue;
      if (p.type === 'text' && text === null && typeof p.text === 'string') text = p.text;
      // 校验后保留原始对象，避免 zod strip 契约外字段（如 params）丢上下文
      else if (
        p.type === 'openui_action' &&
        action === null &&
        S.openUiActionPartSchema.safeParse(p).success
      ) {
        action = p;
      }
    }
  } else if (isRecord(content) && content.type === 'text' && typeof content.text === 'string') {
    text = content.text;
  }
  const base = text ?? fallback;
  if (!action) return base;
  let params = action.params;
  if (
    action.context !== undefined &&
    isRecord(params) &&
    'context' in params &&
    Bun.deepEquals(params.context, action.context)
  ) {
    const { context: _dup, ...rest } = params;
    params = Object.keys(rest).length ? rest : undefined;
  }
  const payload = JSON.stringify({
    ...(params === undefined ? {} : { params }),
    ...(action.context === undefined ? {} : { context: action.context }),
    ...(action.formState === undefined ? {} : { formState: action.formState }),
    ...(action.formName === undefined ? {} : { formName: action.formName }),
  });
  return payload === '{}' ? base : `${base}\n\n[openui_action] ${payload}`;
}

export async function prepareRunOutputs(
  input: RunOutputsIdentity & { sourceRunId?: string; sourcePath?: string },
) {
  const dir = await core.prepareOutputDraft({ root: input.workspacesDir, ...input });
  return { dir, hostPath: toHostWorkspacePath(input, dir) };
}

export async function lastMessageIdOfRun(db: Database, runId: string) {
  const M = schema.messages;
  const [row] = await db
    .select({ id: M.id })
    .from(M)
    .where(eq(M.runId, runId))
    .orderBy(desc(M.createdAt), desc(M.id))
    .limit(1);
  if (!row) throw new Error(`run ${runId} has no persisted message boundary`);
  return row.id;
}

export const recordOutputSandboxSettlement = (
  id: RunOutputsIdentity,
  outcome: { settlement: S.ExecutionSettlement },
) =>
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
  const storage = { root: id.workspacesDir, ...id };
  if (input.cleanupError !== undefined)
    await core.setOutputDraftBlocked(storage, input.cleanupError);
  if (input.messagesWritten === false) {
    return {
      published: false,
      problem: `${MESSAGES_NOT_SAVED_ERROR}：${input.messageSaveError ?? '消息保存被拒绝，运行可能已由外部终止'}`,
    };
  }
  const blocked = await core.outputDraftBlockedReason(storage);
  const problem =
    blocked !== null
      ? `容器未能确认停止，产出未发布：${blocked}`
      : input.retrying
        ? '基础设施重试中，本轮产出未发布'
        : undefined;
  if (problem !== undefined) return { published: false, problem };
  await core.publishOutputSnapshot({
    ...storage,
    status: input.status,
    userMessageId: input.userMessageId,
    afterMessageId:
      typeof input.afterMessageId === 'string'
        ? input.afterMessageId
        : await input.afterMessageId(),
  });
  await core.setOutputDraftBlocked(storage, null);
  return { published: true };
}

const MAX_FORK_BYTES = 64 * 1024 * 1024;
const lstatOrNull = (p: string) =>
  lstat(p).catch((e: unknown) => {
    if (S.hasErrorCode(e, 'ENOENT')) return null;
    throw e;
  });

async function findSessionFile(sessionsRoot: string, sessionId: string): Promise<string | null> {
  const projects = join(sessionsRoot, 'projects');
  const pInfo = await lstatOrNull(projects);
  if (!pInfo) return null;
  if (pInfo.isSymbolicLink() || !pInfo.isDirectory())
    core.fail('INVALID_INPUT', 'fork 转写目录不是普通目录');
  const reader = await opendir(projects);
  try {
    let seen = 0;
    for await (const entry of reader) {
      if (++seen > 1_000) core.fail('INVALID_INPUT', 'fork 转写项目目录超过上限');
      if (!entry.isDirectory()) continue;
      const dir = join(projects, entry.name);
      const dInfo = await lstatOrNull(dir);
      if (!dInfo || dInfo.isSymbolicLink() || !dInfo.isDirectory()) {
        core.fail('INVALID_INPUT', 'fork 转写目录不是普通目录');
      }
      const cand = join(dir, `${sessionId}.jsonl`);
      const fInfo = await lstatOrNull(cand);
      if (fInfo && !fInfo.isSymbolicLink() && fInfo.isFile() && fInfo.nlink === 1) return cand;
    }
  } finally {
    await reader.close().catch((e: unknown) => {
      if (!S.hasErrorCode(e, 'ERR_DIR_CLOSED')) throw e;
    });
  }
  return null;
}

export async function readForkUuidMap(
  sessionsRoot: string,
  newSessionId: string,
  wanted: ReadonlySet<string>,
): Promise<Array<{ from: string; to: string }>> {
  const file = await findSessionFile(sessionsRoot, newSessionId);
  if (!file) return [];
  const info = await lstat(file).catch(() => null);
  if (!info || info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) {
    core.fail('INVALID_INPUT', 'fork 转写文件不是普通文件');
  }
  if (info.size > MAX_FORK_BYTES) core.fail('INVALID_INPUT', 'fork 转写文件超过上限');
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
    if (typeof from === 'string' && wanted.has(from) && from !== entry.uuid)
      map.push({ from, to: entry.uuid });
    if (map.length > 100_000) core.fail('INVALID_INPUT', 'fork 转写映射条数超过上限');
  };
  const reader = Bun.file(file).stream().getReader();
  const dec = new TextDecoder();
  let [bytes, buf] = [0, ''];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_FORK_BYTES) core.fail('INVALID_INPUT', 'fork 转写文件超过上限');
      buf += dec.decode(value, { stream: true });
      for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
        handleLine(buf.slice(0, nl).replace(/\r$/, ''));
        buf = buf.slice(nl + 1);
      }
    }
    buf += dec.decode();
    if (buf) handleLine(buf.replace(/\r$/, ''));
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return map;
}
