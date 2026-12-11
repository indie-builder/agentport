import { rm } from 'node:fs/promises';
import { resolve, sep } from 'node:path';

import * as C from '@agentport/core';
import { fail, notFound } from '@agentport/core';
import { logEvent, type Logger } from '@agentport/core/logger';
import { type Database, idSuffix, newId, repo } from '@agentport/db';
import * as S from '@agentport/shared';
import type { SQL } from 'bun';

import type { Config } from '../../config.js';
import { readWorkspaceOutput } from '../../lib/outputs.js';
import { closeSessionSandboxes } from '../../queue/session-cleanup.js';
import { requireRunQueueCapacity } from '../runs/capacity.js';
import { enqueueRunJob, enqueueRunOrRollback, failRunEnqueue } from '../runs/enqueue.js';
import { enforceContentPolicy, failContentApprovalRequired } from '../security/policy-gate.js';
import { CONVERSATION_MISSING, outputSelectionProblem } from './access.js';
import * as UI from './openui.js';

export type StartRunDependencies = {
  db: Database;
  client: SQL;
  config: Config;
  log: Logger;
  requestId: string;
  authorize: (p: S.PermissionId, r: S.AccessResource, notFoundMessage?: string) => Promise<void>;
};
type Deps = StartRunDependencies;
type User = Extract<S.Principal, { kind: 'user' }>;
type Parts = ReturnType<typeof UI.openUiActionContent>;
type ActPol = ReturnType<typeof UI.openUiActionPolicyInputs>;
type Rec = Record<string, unknown>;
type DelIn = {
  client: SQL;
  redisUrl: string;
  deletion: repo.chat.ConversationDeletionInput;
  sessionCleanupTimeoutMs?: number | undefined;
};
const chat = repo.chat;
const userSub = (businessId: string) => ({ kind: 'user' as const, businessId });
const attTitle = (m: string, a: Array<{ filename: string }>) =>
  m.trim() ? m.slice(0, 80) : C.displayAttachmentFilename(a[0]?.filename ?? '').slice(0, 80) || '附件';
const authConvUpd = (d: Deps, cv: { id: string; createdBy: string | null }) => {
  const res = { objectId: cv.id, createdBy: cv.createdBy, privateContent: true };
  return d.authorize('conversations.update', res, CONVERSATION_MISSING);
};

export async function deleteConversationWithSandboxes(i: DelIn) {
  const run = async (db: Database) => {
    const snap = await chat.prepareConversationDeletion(db, i.deletion);
    if (!snap) return null;
    const ms = i.sessionCleanupTimeoutMs;
    const o = {
      redisUrl: i.redisUrl,
      targets: snap.targets,
      ...(ms !== undefined && { timeoutMs: ms }),
    };
    await closeSessionSandboxes(o);
    return (await chat.deleteConversation(db, { ...i.deletion, expected: snap })) ? snap : null;
  };
  return repo.locks.withAdvisoryLock(i.client, repo.locks.AGENT_BINDINGS_LOCK_KEY, run, 40_000);
}
export const deleteCreatedConversation = (c: Pick<Deps, 'client' | 'config'>, id: string, uid: string) => {
  const deletion = { id, access: { businessId: uid, scopes: ['own_data' as const] } };
  return deleteConversationWithSandboxes({
    client: c.client,
    redisUrl: c.config.REDIS_URL,
    deletion,
  });
};
const polBase = (d: Deps, actor: string, agentId: string) => {
  const { db, log, requestId } = d;
  const p1 = { db, log, requestId, actor, anthropicBaseUrl: d.config.ANTHROPIC_BASE_URL };
  return { ...p1, agentId, sourceKind: 'run_prompt' as const };
};
const admitMeta = (
  ag: { publishedVersion: number | null },
  p: { eventId: string | null; approvalId: string | null },
) => ({
  ...(ag.publishedVersion !== null && { agentVersion: ag.publishedVersion }),
  ...(p.eventId !== null && { policyEventId: p.eventId }),
  ...(p.approvalId !== null && { consumePolicyApprovalId: p.approvalId }),
});
const auditReq = (d: Deps, actor: string, target: string, input: Rec, dedupeKey?: string) => {
  const b = { actor, action: 'agent.run.requested', target, status: 'ok' as const };
  return repo.audit.writeAudit(d.db, d.log, {
    ...b,
    input,
    requestId: d.requestId,
    ...(dedupeKey ? { dedupeKey } : {}),
  });
};
const redactParts = (orig: Parts | undefined, pol: ActPol | undefined, text: string, red: readonly string[]) =>
  orig ? ([{ ...orig[0], text }, pol ? pol.apply(red) : orig[1]] as Parts) : undefined;
async function verifyAgent(d: Deps, agent: repo.agents.AgentRow, disabledMsg: string) {
  if (!agent.enabled) fail('AGENT_DISABLED', disabledMsg);
  await d.authorize('agents.use', { agentId: agent.id }, C.AGENT_SELECTION_MISSING_MESSAGE);
}
async function checkOutSel(c: Pick<Deps, 'db' | 'config'>, cid: string | undefined, out: S.OutputRef) {
  if (cid === undefined) fail('INVALID_INPUT', '选择已发布成果前，需要先在对应会话里继续');
  const conv = await chat.getConversation(c.db, cid);
  const slug = conv ? await repo.agents.findAgentSlug(c.db, conv.agentId) : null;
  if (!conv || slug === null) notFound('conversation', CONVERSATION_MISSING);
  try {
    const o = { slug, conversationId: conv.id, runId: out.runId, path: out.path };
    await readWorkspaceOutput(c, o);
  } catch (err) {
    const p = outputSelectionProblem(err);
    if (p) fail(p.code, p.message);
    throw err;
  }
}
async function replayExternal(d: Deps, u: User, run: repo.chat.AgentRun, req: repo.chat.ExternalRequest) {
  const done = (r: repo.chat.AgentRun) => ({
    runId: r.id,
    conversationId: r.conversationId,
    replayed: true as const,
  });
  const enq = async (r: repo.chat.AgentRun, prompt: string) => {
    const j = { runId: r.id, agentId: r.agentId, conversationId: r.conversationId, prompt };
    await enqueueRunJob(d, j);
    return done(r);
  };
  if (run.status !== 'queued' && !repo.runs.isNeverStartedFailure(run)) return done(run);
  const stored = await chat.getRunUserMessageText(d.db, run.id);
  if (stored === null) failRunEnqueue();
  if (run.status === 'queued') return enq(run, stored);
  const { id: runId, agentId } = run;
  const sourceId = `external:${req.sourceKind}:${req.sourceId}:${req.idempotencyKey}`;
  const payload = ([text]: [string, ...string[]]) => ({
    data: text,
    binding: { runId, idempotencyKey: req.idempotencyKey, text },
  });
  const base = polBase(d, run.initiatedBy ?? u.businessId, agentId);
  const p = {
    ...base,
    texts: [stored] as [string],
    payload,
    origin: 'external' as const,
    sourceId,
  };
  const { approvalId, payload: prompt } = await enforceContentPolicy({ ...p, runId });
  if (approvalId !== null) {
    const apr = await repo.security.getPolicyApproval(d.db, approvalId);
    if (apr?.status !== 'approved') failContentApprovalRequired(approvalId, '审批后重试同一请求');
  }
  if (await chat.requeueInfraFailedRun(d.db, runId, prompt, approvalId ?? undefined)) return enq(run, prompt);
  const latest = await chat.getRun(d.db, runId);
  if (!latest || repo.runs.isNeverStartedFailure(latest)) failRunEnqueue();
  return latest.status === 'queued' ? enq(latest, prompt) : done(latest);
}

export type StartRunRecovery = {
  runId: string;
  conversationId: string;
  prompt?: string;
  attachments?: S.MessageAttachment[];
  auditInput?: Rec;
};

async function recoverAdmittedRun(u: User, d: Deps, recovery: StartRunRecovery) {
  const run = await chat.getRun(d.db, recovery.runId);
  if (!run) fail('CONFLICT', C.ORIGINAL_RUN_UNAVAILABLE_MESSAGE);
  if (run.initiatedBy !== u.businessId) fail('FORBIDDEN', C.ORIGINAL_RUN_UNAVAILABLE_MESSAGE);
  const out = {
    runId: run.id,
    conversationId: run.conversationId,
    ...(recovery.attachments?.length && { attachments: recovery.attachments }),
  };
  if (run.status === 'queued' || repo.runs.isNeverStartedFailure(run)) {
    const prompt = recovery.prompt ?? (await chat.getRunUserMessageText(d.db, run.id));
    if (prompt === null) failRunEnqueue();
    await enqueueRunJob(d, { runId: run.id, agentId: run.agentId, conversationId: run.conversationId, prompt });
    logEvent(d.log, 'run enqueued', { runId: run.id, queue: S.RUNS_QUEUE });
  }
  await auditReq(
    d,
    u.businessId,
    run.id,
    recovery.auditInput ?? { agentId: run.agentId },
    `aud_chatreq_${idSuffix(run.id)}`,
  );
  return out;
}

type StartOpts = {
  trigger?: 'chat' | 'event';
  auditInput?: Rec;
  externalRequest?: repo.chat.ExternalRequest;
  maxConcurrentRuns?: number | null;
  metadata?: Record<string, string>;
  recovery?: StartRunRecovery;
  onAdmitted?: (recovery: StartRunRecovery) => Promise<void>;
};
export async function startRun(u: User, body: S.ChatRequest, d: Deps, opts?: StartOpts) {
  if (opts?.recovery) return recoverAdmittedRun(u, d, opts.recovery);
  const { openuiAction: act, attachments: atts, output: out, conversationId: cid } = body;
  const msg = body.message ?? '';
  if (atts !== undefined && act !== undefined) fail('INVALID_INPUT', '附件与生成式 UI 动作不能同时发送，请只保留一种');
  const pairing = act ? UI.sourcePairingProblem(act) : null;
  if (pairing !== null) fail('INVALID_INPUT', pairing);
  if (act?.type === 'open_url') return null;
  const origParts = act ? UI.openUiActionContent(act) : undefined;
  if (origParts && Buffer.byteLength(JSON.stringify(origParts)) > UI.OPENUI_ACTION_MAX_BYTES)
    fail('PAYLOAD_TOO_LARGE', '生成式 UI 动作数据超过 64KB 上限，未发送');
  const srcErr = act ? await UI.checkOpenUiActionSource(d.db, cid, act) : null;
  if (srcErr !== null) fail('INVALID_INPUT', srcErr);
  if (out !== undefined) await checkOutSel(d, cid, out);
  const uid = u.businessId;
  const extReq = opts?.externalRequest;
  if (extReq !== undefined) {
    const ex = await chat.findExternalRequestRun(d.db, extReq);
    if (ex) {
      if (ex.initiatedBy !== uid) {
        await d.authorize(
          'runs.read',
          { objectId: ex.id, createdBy: ex.initiatedBy, privateContent: true },
          C.ORIGINAL_RUN_UNAVAILABLE_MESSAGE,
        );
      }
      return replayExternal(d, u, ex, extReq);
    }
  }
  const agent =
    body.agentId === undefined
      ? ((await repo.agents.getDefaultAgent(d.db)) ?? fail('SERVICE_UNAVAILABLE', '通用助手尚未初始化，请稍后重试'))
      : ((await repo.agents.getAgent(d.db, body.agentId)) ?? notFound('agent'));
  const agentId = agent.id;
  await verifyAgent(d, agent, S.CHAT_AGENT_DISABLED_MESSAGE);
  const reqAgentConv = async (id: string) => {
    const conv = await chat.getConversation(d.db, id);
    if (!conv || conv.agentId !== agentId) notFound('conversation', S.CONVERSATION_NOT_IN_AGENT_MESSAGE);
    return conv;
  };
  if (cid === undefined) {
    await d.authorize('conversations.create', { createdBy: uid });
    if (opts?.trigger === 'event') await d.authorize('conversations.update', { createdBy: uid }, CONVERSATION_MISSING);
  } else await authConvUpd(d, await reqAgentConv(cid));
  await requireRunQueueCapacity();
  const uploads = (atts ?? []).map(C.decodeAttachmentInput).map((a) => ({
    a,
    text: S.isTextAttachment(a.mimeType) ? a.data.toString('utf8') : '',
  }));
  const actPol = origParts ? UI.openUiActionPolicyInputs(origParts[1]) : undefined;
  const valN = actPol?.values.length ?? 0;
  const origin = (extReq !== undefined || opts?.trigger === 'event' ? 'external' : 'chat') as 'external' | 'chat';
  const texts: [string, ...string[]] = [
    msg,
    act?.message ?? '',
    ...(actPol?.values ?? []),
    ...uploads.map((x) => x.text),
  ];
  const extraTexts = [...uploads.map((x) => x.a.filename), ...(actPol ? new Set(actPol.keys) : [])];
  const p1 = { ...polBase(d, uid, agentId), ...(cid && { conversationId: cid }) };
  const p2 = { origin, sourceId: cid ?? d.requestId, texts, extraTexts };
  const payload = ([text, actText, ...rest]: [string, ...string[]]) => {
    const aTxt = actText ?? origParts?.[0].text ?? '';
    const openuiAction = redactParts(origParts, actPol, aTxt, rest.slice(0, valN));
    const attTexts = rest.slice(valN);
    const attachments = uploads.map(({ a, text: orig }, idx) => {
      const red = attTexts[idx];
      if (red === undefined || red === orig) return a;
      const data = Buffer.from(red, 'utf8');
      if (data.length > S.attachmentByteLimit(a.mimeType))
        fail('PAYLOAD_TOO_LARGE', '脱敏后的附件超过文件大小上限，请缩小附件后重试');
      return { ...a, data, size: data.length, sha256: C.sha256Hex(data) };
    });
    const attMeta = attachments.map(({ filename, sha256 }, idx) => ({
      filename,
      sha256,
      submittedSha256: uploads[idx]?.a.sha256,
    }));
    const submittedActionHash = C.sha256Hex(C.canonicalJson(act ?? null));
    const submittedMessageHash = C.sha256Hex(msg);
    const b1 = { conversationId: cid ?? null, message: text, submittedMessageHash };
    const b2 = { openuiAction, submittedActionHash, output: out, attachments: attMeta };
    return { data: { message: text, openuiAction, attachments }, binding: { ...b1, ...b2 } };
  };
  const pol = await enforceContentPolicy({ ...p1, ...p2, payload });
  const { message, openuiAction: actParts, attachments: finalAtts } = pol.payload;
  let createdId: string | undefined;
  let reqCid = cid;
  let written: S.MessageAttachment[] | undefined;
  const [root, slug, subject] = [d.config.WORKSPACES_DIR, agent.slug, userSub(uid)];
  const rollback = async () => {
    if (createdId) await deleteCreatedConversation(d, createdId, uid).catch(() => {});
  };
  if (atts !== undefined) {
    if (reqCid === undefined) {
      createdId = newId('conversation');
      const title = attTitle(message, atts);
      await chat.createConversation(d.db, { id: createdId, agentId, title, subject });
      reqCid = createdId;
    } else await reqAgentConv(reqCid);
    try {
      const o = { root, slug, conversationId: reqCid, attachments: finalAtts };
      written = await C.writeConversationAttachments(o);
    } catch (err) {
      await rollback();
      throw err;
    }
  }
  const wOpt = written ? { attachments: written } : {};
  const tContent = { type: 'text', text: message, ...wOpt, ...(out && { output: out }) };
  const actContent = actParts && (out ? [{ ...actParts[0], output: out }, actParts[1]] : actParts);
  const userContent = actContent ?? tContent;
  let admitted: Awaited<ReturnType<typeof chat.admitChatRun>>;
  try {
    const base = { agentId, message, subject, trigger: opts?.trigger ?? 'chat', userContent };
    const opt = {
      ...(reqCid && { conversationId: reqCid }),
      ...(extReq && { externalRequest: extReq }),
      ...(opts?.maxConcurrentRuns !== undefined && { maxConcurrentRuns: opts.maxConcurrentRuns }),
      ...(opts?.metadata !== undefined && { metadata: opts.metadata }),
    };
    admitted = await chat.admitChatRun(d.db, { ...base, ...admitMeta(agent, pol), ...opt });
  } catch (err) {
    if (written && reqCid) {
      const dir = resolve(C.conversationInputsDir({ root, slug, conversationId: reqCid }));
      const drop = written.map((a) => {
        const f = resolve(dir, `${a.id}${S.attachmentExtension(a.mimeType)}`);
        return f.startsWith(`${dir}${sep}`) ? rm(f, { force: true }) : Promise.resolve();
      });
      const warn = (e: unknown) => d.log.warn({ err: e }, 'attachment cleanup after admission failure failed');
      await Promise.all(drop).catch(warn);
    }
    await rollback();
    throw err;
  }
  const { run, conversationId } = admitted;
  if (admitted.replayed === true)
    return extReq ? replayExternal(d, u, run, extReq) : { runId: run.id, conversationId, replayed: true as const };
  const aNames = written?.map((a) => a.filename);
  const attA = written ? { attachmentCount: written.length, attachmentNames: aNames } : {};
  const om = act?.messageId ? { openuiMessageId: act.messageId } : {};
  const ob = act?.blockKey ? { openuiBlockKey: act.blockKey } : {};
  const actA = act ? { openuiAction: act.type, ...om, ...ob } : {};
  const audIn = opts?.auditInput ?? { agentId, prompt: message, ...attA, ...actA };
  await opts?.onAdmitted?.({
    runId: run.id,
    conversationId,
    prompt: message,
    ...(written?.length && { attachments: written }),
    auditInput: audIn,
  });
  await enqueueRunJob(d, { runId: run.id, agentId, conversationId, prompt: message }, { fresh: true });
  logEvent(d.log, 'run enqueued', { runId: run.id, queue: S.RUNS_QUEUE });
  await auditReq(d, uid, run.id, audIn, `aud_chatreq_${idSuffix(run.id)}`);
  return { runId: run.id, conversationId, ...(written?.length && { attachments: written }) };
}

export async function regenerateLastRun(u: User, conversationId: string, d: Deps) {
  const conv = await chat.getConversation(d.db, conversationId);
  if (!conv) notFound('conversation', '会话不存在或已被删除；请刷新后重试');
  const { agentId } = conv;
  const agent = (await repo.agents.getAgent(d.db, agentId)) ?? notFound('agent');
  await verifyAgent(d, agent, '该智能体已停用，无法重新生成；请到智能体页面启用后再试');
  await authConvUpd(d, conv);
  await requireRunQueueCapacity();
  const last = await chat.getLastUserMessage(d.db, conversationId);
  if (!last || last.runId === null) fail('CONFLICT', S.REGENERATE_MISSING_MESSAGE);
  const origText = chat.messageText(last.content) ?? '';
  const parsed = UI.openUiActionContentSchema.safeParse(last.content);
  const origParts = parsed.success ? parsed.data : undefined;
  const atts = S.messageAttachments(last.content);
  const [root, slug, uid] = [d.config.WORKSPACES_DIR, agent.slug, u.businessId];
  const readAtt = async (attachment: S.MessageAttachment) => {
    const f = await C.readConversationAttachment({ root, slug, conversationId, attachment });
    return f.data.toString('utf8');
  };
  const attTexts = await Promise.all(atts.filter((a) => S.isTextAttachment(a.mimeType)).map(readAtt));
  const actPol = origParts ? UI.openUiActionPolicyInputs(origParts[1]) : undefined;
  const names = atts.map((a) => a.filename);
  const extraTexts = [...attTexts, ...names, ...(actPol ? new Set(actPol.keys) : [])];
  const attMeta = atts.map(({ filename, sha256 }) => ({ filename, sha256 }));
  const p1 = { ...polBase(d, uid, agentId), conversationId, origin: 'regenerate' as const };
  const texts: [string, ...string[]] = [origText, ...(actPol?.values ?? [])];
  const payload = ([message, ...red]: [string, ...string[]]) => {
    const openuiAction = redactParts(origParts, actPol, message, red);
    const storedTextHash = C.sha256Hex(origText);
    const b1 = { conversationId, messageId: last.id, message, storedTextHash };
    const binding = { ...b1, openuiAction, attachments: attMeta };
    return { data: { message, openuiAction }, binding };
  };
  const pol = await enforceContentPolicy({ ...p1, sourceId: last.id, texts, extraTexts, payload });
  const regeneratePrompt = { messageId: last.id, text: pol.payload.message };
  const a1 = { agentId, message: '', subject: userSub(uid), trigger: 'chat' as const };
  const a2 = { conversationId, regenerate: true as const, regeneratePrompt };
  const admIn = { ...a1, ...a2, ...admitMeta(agent, pol) };
  const { run, regenerate: reg } = await chat.admitChatRun(d.db, admIn);
  if (!reg) fail('CONFLICT', S.REGENERATE_MISSING_MESSAGE);
  const { prompt, replacesRunId, forkFromMessageUuid } = reg;
  const regenerateContent = { openuiAction: pol.payload.openuiAction };
  const fork = forkFromMessageUuid !== undefined ? { forkFromMessageUuid } : {};
  const j1 = { runId: run.id, agentId, conversationId, prompt, requestId: d.requestId };
  const job = { ...j1, replacesRunId, regenerateContent, ...fork };
  const rb = { cleanupMessage: 'regenerate enqueue failure cleanup failed' };
  await enqueueRunOrRollback(d, job, rb);
  d.log.info({ runId: run.id, replacesRunId }, 'regenerate run enqueued');
  await auditReq(d, uid, run.id, { agentId, regenerateOf: replacesRunId });
  return { runId: run.id, conversationId };
}
