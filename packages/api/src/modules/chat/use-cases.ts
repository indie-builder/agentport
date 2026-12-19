import { rm } from 'node:fs/promises';
import { resolve, sep } from 'node:path';

import * as C from '@agentport/core';
import { fail, notFound } from '@agentport/core';
import { logEvent } from '@agentport/core/logger';
import { type Database, idSuffix, newId, repo } from '@agentport/db';
import * as S from '@agentport/shared';
import type { SQL } from 'bun';

import { authorize, authorizeObject } from '../../http/access.js';
import type { RequestContext as Ctx } from '../../http/context.js';
import { statWorkspaceOutput } from '../../lib/outputs.js';
import { publishUserEvent } from '../../queue/producer.js';
import { closeSessionSandboxes } from '../../queue/session-cleanup.js';
import { checkPromptPolicy } from '../runs/access.js';
import { requireRunQueueCapacity } from '../runs/capacity.js';
import { enqueueRunJob, enqueueRunOrRollback, failRunEnqueue } from '../runs/enqueue.js';
import { failContentApprovalRequired } from '../security/policy-gate.js';
import { CONVERSATION_MISSING, outputSelectionProblem } from './access.js';
import { resolveContextRefs } from './context-refs.js';
import * as UI from './openui.js';

export type StartRunRecovery = {
  runId: string;
  conversationId: string;
  prompt?: string;
  attachments?: S.MessageAttachment[];
  auditInput?: Record<string, unknown>;
};
type User = Extract<S.Principal, { kind: 'user' }>;
type Parts = ReturnType<typeof UI.openUiActionContent>;
type ActPol = ReturnType<typeof UI.openUiActionPolicyInputs>;
const chat = repo.chat;
const userSub = (businessId: string) => ({ kind: 'user' as const, businessId });
const attTitle = (m: string, a: Array<{ filename: string }>) =>
  m.trim() ? m.slice(0, 80) : C.displayAttachmentFilename(a[0]?.filename ?? '').slice(0, 80) || '附件';
const authConvUpd = (c: Ctx, cv: { id: string; createdBy: string | null }) =>
  authorizeObject(
    c,
    'conversations.update',
    { objectId: cv.id, createdBy: cv.createdBy, privateContent: true },
    CONVERSATION_MISSING,
  );

export function deleteConversationWithSandboxes(i: {
  client: SQL;
  redisUrl: string;
  deletion: repo.chat.ConversationDeletionInput;
  sessionCleanupTimeoutMs?: number | undefined;
}) {
  const run = async (db: Database) => {
    const snap = await chat.prepareConversationDeletion(db, i.deletion);
    if (!snap) return null;
    const ms = i.sessionCleanupTimeoutMs;
    await closeSessionSandboxes({
      redisUrl: i.redisUrl,
      targets: snap.targets,
      ...(ms !== undefined && { timeoutMs: ms }),
    });
    return (await chat.deleteConversation(db, { ...i.deletion, expected: snap })) ? snap : null;
  };
  return repo.locks.withAdvisoryLock(i.client, `conversation:${i.deletion.id}`, run, 40_000);
}
export async function deleteCreatedConversation(c: Pick<Ctx, 'db'>, id: string, uid: string) {
  const deletion = { id, access: { businessId: uid, scopes: ['own_data' as const] } };
  const snap = await chat.prepareConversationDeletion(c.db, deletion);
  if (!snap || snap.targets.some((t) => t.sandboxIds.length > 0)) return null;
  return (await chat.deleteConversation(c.db, { ...deletion, expected: snap })) ? snap : null;
}
const admitMeta = (
  ag: { publishedVersion: number | null },
  p: { eventId: string | null; approvalId: string | null },
) => ({
  ...(ag.publishedVersion !== null && { agentVersion: ag.publishedVersion }),
  ...(p.eventId !== null && { policyEventId: p.eventId }),
  ...(p.approvalId !== null && { consumePolicyApprovalId: p.approvalId }),
});
const auditReq = (c: Ctx, actor: string, target: string, input: Record<string, unknown>, dedupeKey?: string) => {
  const b = { actor, action: 'agent.run.requested', target, status: 'ok' as const, input, requestId: c.requestId };
  return repo.audit.writeAudit(c.db, c.log, { ...b, ...(dedupeKey && { dedupeKey }) });
};
const redactParts = (orig: Parts | undefined, pol: ActPol | undefined, text: string, red: readonly string[]) =>
  orig ? ([{ ...orig[0], text }, pol ? pol.apply(red) : orig[1]] as Parts) : undefined;
async function verifyAgent(c: Ctx, agent: repo.agents.AgentRow, disabledMsg: string) {
  if (!agent.enabled) fail('AGENT_DISABLED', disabledMsg);
  await authorizeObject(c, 'agents.use', { agentId: agent.id }, C.AGENT_SELECTION_MISSING_MESSAGE);
}
async function checkOutSel(c: Pick<Ctx, 'db' | 'config'>, cid: string | undefined, out: S.OutputRef) {
  if (cid === undefined) fail('INVALID_INPUT', '选择已发布成果前，需要先在对应会话里继续');
  const conv = await chat.getConversation(c.db, cid);
  const slug = conv ? await repo.agents.findAgentSlug(c.db, conv.agentId) : null;
  if (!conv || slug === null) notFound('conversation', CONVERSATION_MISSING);
  try {
    await statWorkspaceOutput(c, { slug, conversationId: conv.id, runId: out.runId, path: out.path });
  } catch (err) {
    const p = outputSelectionProblem(err);
    if (p) fail(p.code, p.message);
    throw err;
  }
}
async function replayExternal(c: Ctx, u: User, run: repo.chat.AgentRun, req: repo.chat.ExternalRequest) {
  const done = (r: repo.chat.AgentRun) => ({ runId: r.id, conversationId: r.conversationId, replayed: true as const });
  const enq = async (r: repo.chat.AgentRun, prompt: string) => {
    await enqueueRunJob(c, { runId: r.id, agentId: r.agentId, conversationId: r.conversationId, prompt });
    return done(r);
  };
  if (run.status !== 'queued' && !repo.runs.isNeverStartedFailure(run)) return done(run);
  const stored = (await chat.getRunUserMessageText(c.db, run.id)) ?? failRunEnqueue();
  if (run.status === 'queued') return enq(run, stored);
  const { id: runId, agentId } = run;
  const sourceId = `external:${req.sourceKind}:${req.sourceId}:${req.idempotencyKey}`;
  const payload = ([text]: [string, ...string[]]) => ({
    data: text,
    binding: { runId, idempotencyKey: req.idempotencyKey, text },
  });
  const { approvalId, payload: prompt } = await checkPromptPolicy(c, {
    actor: run.initiatedBy ?? u.businessId,
    agentId,
    runId,
    texts: [stored],
    origin: 'external',
    sourceId,
    payload,
  });
  if (approvalId !== null && (await repo.security.getPolicyApproval(c.db, approvalId))?.status !== 'approved')
    failContentApprovalRequired(approvalId, '审批后重试同一请求');
  if (await chat.requeueInfraFailedRun(c.db, runId, prompt, approvalId ?? undefined)) return enq(run, prompt);
  const latest = await chat.getRun(c.db, runId);
  if (!latest || repo.runs.isNeverStartedFailure(latest)) failRunEnqueue();
  return latest.status === 'queued' ? enq(latest, prompt) : done(latest);
}
async function recoverAdmittedRun(u: User, c: Ctx, recovery: StartRunRecovery) {
  const run = (await chat.getRun(c.db, recovery.runId)) ?? fail('CONFLICT', C.ORIGINAL_RUN_UNAVAILABLE_MESSAGE);
  if (run.initiatedBy !== u.businessId) fail('FORBIDDEN', C.ORIGINAL_RUN_UNAVAILABLE_MESSAGE);
  if (run.status === 'queued' || repo.runs.isNeverStartedFailure(run)) {
    const prompt = recovery.prompt ?? (await chat.getRunUserMessageText(c.db, run.id)) ?? failRunEnqueue();
    await enqueueRunJob(c, { runId: run.id, agentId: run.agentId, conversationId: run.conversationId, prompt });
    logEvent(c.log, 'run enqueued', { runId: run.id, queue: S.RUNS_QUEUE });
  }
  await auditReq(
    c,
    u.businessId,
    run.id,
    recovery.auditInput ?? { agentId: run.agentId },
    `aud_chatreq_${idSuffix(run.id)}`,
  );
  return {
    runId: run.id,
    conversationId: run.conversationId,
    ...(recovery.attachments?.length && { attachments: recovery.attachments }),
  };
}
type StartOpts = {
  trigger?: 'chat' | 'event';
  auditInput?: Record<string, unknown>;
  externalRequest?: repo.chat.ExternalRequest;
  maxConcurrentRuns?: number | null;
  metadata?: Record<string, string>;
  recovery?: StartRunRecovery;
  onAdmitted?: (recovery: StartRunRecovery) => Promise<void>;
};
export async function startRun(u: User, body: S.ChatRequest, c: Ctx, opts?: StartOpts) {
  if (opts?.recovery) return recoverAdmittedRun(u, c, opts.recovery);
  const { openuiAction: act, attachmentIds: attIds, output: out, conversationId: cid } = body;
  const uniqueAttIds = attIds ? [...new Set(attIds)] : [];
  const msg = body.message ?? '';
  if (uniqueAttIds.length > 0 && act !== undefined)
    fail('INVALID_INPUT', '附件与生成式 UI 动作不能同时发送，请只保留一种');
  if (uniqueAttIds.length > S.ATTACHMENT_LIMITS.count)
    C.assertAttachmentSetLimits(Array.from({ length: uniqueAttIds.length }, () => ({ size: 0 })));
  const pairing = act ? UI.sourcePairingProblem(act) : null;
  if (pairing !== null) fail('INVALID_INPUT', pairing);
  if (act?.type === 'open_url') return null;
  const origParts = act ? UI.openUiActionContent(act) : undefined;
  if (origParts && Buffer.byteLength(JSON.stringify(origParts)) > UI.OPENUI_ACTION_MAX_BYTES)
    fail('PAYLOAD_TOO_LARGE', '生成式 UI 动作数据超过 64KB 上限，未发送');
  const [uid, extReq] = [u.businessId, opts?.externalRequest];
  if (extReq !== undefined) {
    const ex = await chat.findExternalRequestRun(c.db, extReq);
    if (ex) {
      if (ex.initiatedBy !== uid)
        await authorizeObject(
          c,
          'runs.read',
          { objectId: ex.id, createdBy: ex.initiatedBy, privateContent: true },
          C.ORIGINAL_RUN_UNAVAILABLE_MESSAGE,
        );
      return replayExternal(c, u, ex, extReq);
    }
  }
  const agent =
    body.agentId === undefined
      ? ((await repo.agents.getDefaultAgent(c.db)) ?? fail('SERVICE_UNAVAILABLE', '通用助手尚未初始化，请稍后重试'))
      : ((await repo.agents.getAgent(c.db, body.agentId)) ?? notFound('agent'));
  const agentId = agent.id;
  await verifyAgent(c, agent, S.CHAT_AGENT_DISABLED_MESSAGE);
  const reqAgentConv = async (id: string) => {
    const conv = await chat.getConversation(c.db, id);
    if (!conv || conv.agentId !== agentId) notFound('conversation', S.CONVERSATION_NOT_IN_AGENT_MESSAGE);
    return conv;
  };
  if (cid === undefined) {
    await authorize(c, 'conversations.create', { createdBy: uid });
    if (opts?.trigger === 'event')
      await authorizeObject(c, 'conversations.update', { createdBy: uid }, CONVERSATION_MISSING);
  } else await authConvUpd(c, await reqAgentConv(cid));
  const srcErr = act ? await UI.checkOpenUiActionSource(c.db, cid, act) : null;
  if (srcErr !== null) fail('INVALID_INPUT', srcErr);
  if (out !== undefined) await checkOutSel(c, cid, out);
  const { promptPrefix, resolved: resolvedContextRefs } = await resolveContextRefs(c, body.contextRefs);
  await requireRunQueueCapacity();
  const stagedAtts = await Promise.all(
    uniqueAttIds.map((attachmentId) =>
      C.readStagedAttachment({ root: c.config.WORKSPACES_DIR, businessId: uid, attachmentId }),
    ),
  );
  const uploads: Array<{ a: C.CommitAttachmentItem; text: string }> = stagedAtts.map((a) => ({
    a,
    text: S.isTextAttachment(a.mimeType) ? a.data.toString('utf8') : '',
  }));
  C.assertAttachmentSetLimits(uploads.map((x) => x.a));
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
  const p1 = { actor: uid, agentId, ...(cid && { conversationId: cid }), origin, sourceId: cid ?? c.requestId };
  const payload = ([text, actText, ...rest]: [string, ...string[]]) => {
    const openuiAction = redactParts(origParts, actPol, actText ?? origParts?.[0].text ?? '', rest.slice(0, valN));
    const attTexts = rest.slice(valN);
    const attachments: C.CommitAttachmentItem[] = uploads.map(({ a, text: orig }, idx) => {
      const red = attTexts[idx];
      if (red === undefined || red === orig) return a;
      const data = Buffer.from(red, 'utf8');
      if (data.length > S.attachmentByteLimit(a.mimeType))
        fail('PAYLOAD_TOO_LARGE', '脱敏后的附件超过文件大小上限，请缩小附件后重试');
      return { ...a, data, size: data.length, sha256: C.sha256Hex(data), modified: true };
    });
    const attMeta = attachments.map(({ filename, sha256 }, idx) => ({
      filename,
      sha256,
      submittedSha256: uploads[idx]?.a.sha256,
    }));
    const b1 = { conversationId: cid ?? null, message: text, submittedMessageHash: C.sha256Hex(msg) };
    const b2 = {
      openuiAction,
      submittedActionHash: C.sha256Hex(C.canonicalJson(act ?? null)),
      output: out,
      attachments: attMeta,
    };
    return { data: { message: text, openuiAction, attachments }, binding: { ...b1, ...b2 } };
  };
  const pol = await checkPromptPolicy(c, { ...p1, texts, extraTexts, payload });
  const { message, openuiAction: actParts, attachments: finalAtts } = pol.payload;
  let [createdId, reqCid, written]: [string | undefined, string | undefined, S.MessageAttachment[] | undefined] = [
    undefined,
    cid,
    undefined,
  ];
  const [root, slug, subject] = [c.config.WORKSPACES_DIR, agent.slug, userSub(uid)];
  const rollback = async () => {
    if (createdId) await deleteCreatedConversation(c, createdId, uid).catch(() => {});
  };
  if (finalAtts.length > 0) {
    if (reqCid === undefined) {
      createdId = reqCid = newId('conversation');
      await chat.createConversation(c.db, { id: createdId, agentId, title: attTitle(message, finalAtts), subject });
    } else await reqAgentConv(reqCid);
    try {
      written = await C.commitConversationAttachments({ root, slug, conversationId: reqCid, attachments: finalAtts });
    } catch (err) {
      await rollback();
      throw err;
    }
    if (uniqueAttIds.length > 0)
      void C.cleanupExpiredStagedAttachments({ root, businessId: uid }).catch(() => undefined);
  }
  const tContent = {
    type: 'text',
    text: message,
    ...(written && { attachments: written }),
    ...(out && { output: out }),
  };
  const userContent = (actParts && (out ? [{ ...actParts[0], output: out }, actParts[1]] : actParts)) ?? tContent;
  let admitted: Awaited<ReturnType<typeof chat.admitChatRun>>;
  const mergedMetadata: Record<string, string> = {
    ...opts?.metadata,
    ...(body.modelOverride !== undefined && { modelOverride: body.modelOverride }),
    ...(body.effortOverride !== undefined && { effortOverride: body.effortOverride }),
  };
  try {
    const base = { agentId, message, subject, trigger: opts?.trigger ?? 'chat', userContent, ...admitMeta(agent, pol) };
    const opt = {
      ...(reqCid && { conversationId: reqCid }),
      ...(extReq && { externalRequest: extReq }),
      ...(opts?.maxConcurrentRuns !== undefined && { maxConcurrentRuns: opts.maxConcurrentRuns }),
      ...(Object.keys(mergedMetadata).length > 0 && { metadata: mergedMetadata }),
    };
    admitted = await chat.admitChatRun(c.db, { ...base, ...opt });
  } catch (err) {
    if (written && reqCid) {
      const dir = resolve(C.conversationInputsDir({ root, slug, conversationId: reqCid }));
      const drop = written.map((a) => {
        const f = resolve(dir, `${a.id}${S.attachmentExtension(a.mimeType)}`);
        return f.startsWith(`${dir}${sep}`) ? rm(f, { force: true }) : Promise.resolve();
      });
      await Promise.all(drop).catch((e) => c.log.warn({ err: e }, 'attachment cleanup after admission failure failed'));
    }
    await rollback();
    throw err;
  }
  const { run, conversationId } = admitted;
  if (admitted.replayed === true)
    return extReq ? replayExternal(c, u, run, extReq) : { runId: run.id, conversationId, replayed: true as const };
  const attA = written ? { attachmentCount: written.length, attachmentNames: written.map((a) => a.filename) } : {};
  const ctxA = resolvedContextRefs.length
    ? { contextRefCount: resolvedContextRefs.length, contextRefs: resolvedContextRefs.map((r) => `${r.kind}:${r.id}`) }
    : {};
  const actA = act
    ? {
        openuiAction: act.type,
        ...(act.messageId && { openuiMessageId: act.messageId }),
        ...(act.blockKey && { openuiBlockKey: act.blockKey }),
      }
    : {};
  const runtimeOverrides = {
    ...(body.modelOverride !== undefined && { modelOverride: body.modelOverride }),
    ...(body.effortOverride !== undefined && { effortOverride: body.effortOverride }),
  };
  const runPrompt = promptPrefix ? `${promptPrefix}\n\n${message}` : message;
  const audIn = opts?.auditInput ?? { agentId, prompt: message, ...attA, ...ctxA, ...actA, ...runtimeOverrides };
  await opts?.onAdmitted?.({
    runId: run.id,
    conversationId,
    prompt: runPrompt,
    ...(written?.length && { attachments: written }),
    auditInput: audIn,
  });
  await enqueueRunJob(c, { runId: run.id, agentId, conversationId, prompt: runPrompt }, { fresh: true });
  void publishUserEvent(uid, { type: 'run_status', conversationId, runId: run.id, status: 'queued' });
  logEvent(c.log, 'run enqueued', { runId: run.id, queue: S.RUNS_QUEUE });
  await auditReq(c, uid, run.id, audIn, `aud_chatreq_${idSuffix(run.id)}`);
  return { runId: run.id, conversationId, ...(written?.length && { attachments: written }) };
}
export async function regenerateLastRun(u: User, conversationId: string, c: Ctx) {
  const conv =
    (await chat.getConversation(c.db, conversationId)) ??
    notFound('conversation', '会话不存在或已被删除；请刷新后重试');
  const { agentId } = conv;
  const agent = (await repo.agents.getAgent(c.db, agentId)) ?? notFound('agent');
  await verifyAgent(c, agent, '该智能体已停用，无法重新生成；请到智能体页面启用后再试');
  await authConvUpd(c, conv);
  await requireRunQueueCapacity();
  const last = await chat.getLastUserMessage(c.db, conversationId);
  if (!last || last.runId === null) fail('CONFLICT', S.REGENERATE_MISSING_MESSAGE);
  const origText = chat.messageText(last.content) ?? '';
  const parsed = UI.openUiActionContentSchema.safeParse(last.content);
  const origParts = parsed.success ? parsed.data : undefined;
  const atts = S.messageAttachments(last.content);
  const [root, slug, uid] = [c.config.WORKSPACES_DIR, agent.slug, u.businessId];
  const attTexts = await Promise.all(
    atts
      .filter((a) => S.isTextAttachment(a.mimeType))
      .map(async (attachment) =>
        (await C.readConversationAttachment({ root, slug, conversationId, attachment })).data.toString('utf8'),
      ),
  );
  const actPol = origParts ? UI.openUiActionPolicyInputs(origParts[1]) : undefined;
  const extraTexts = [...attTexts, ...atts.map((a) => a.filename), ...(actPol ? new Set(actPol.keys) : [])];
  const attMeta = atts.map(({ filename, sha256 }) => ({ filename, sha256 }));
  const p1 = { actor: uid, agentId, conversationId, origin: 'regenerate' as const, sourceId: last.id };
  const payload = ([message, ...red]: [string, ...string[]]) => {
    const openuiAction = redactParts(origParts, actPol, message, red);
    const binding = {
      conversationId,
      messageId: last.id,
      message,
      storedTextHash: C.sha256Hex(origText),
      openuiAction,
      attachments: attMeta,
    };
    return { data: { message, openuiAction }, binding };
  };
  const pol = await checkPromptPolicy(c, { ...p1, texts: [origText, ...(actPol?.values ?? [])], extraTexts, payload });
  const a1 = {
    agentId,
    message: '',
    subject: userSub(uid),
    trigger: 'chat' as const,
    conversationId,
    regenerate: true as const,
  };
  const regeneratePrompt = { messageId: last.id, text: pol.payload.message };
  const { run, regenerate: reg } = await chat.admitChatRun(c.db, { ...a1, regeneratePrompt, ...admitMeta(agent, pol) });
  if (!reg) fail('CONFLICT', S.REGENERATE_MISSING_MESSAGE);
  const { prompt, replacesRunId, forkFromMessageUuid } = reg;
  const j1 = { runId: run.id, agentId, conversationId, prompt, requestId: c.requestId, replacesRunId };
  const job = {
    ...j1,
    regenerateContent: { openuiAction: pol.payload.openuiAction },
    ...(forkFromMessageUuid && { forkFromMessageUuid }),
  };
  await enqueueRunOrRollback(c, job, { cleanupMessage: 'regenerate enqueue failure cleanup failed' });
  void publishUserEvent(uid, { type: 'run_status', conversationId, runId: run.id, status: 'queued' });
  c.log.info({ runId: run.id, replacesRunId }, 'regenerate run enqueued');
  await auditReq(c, uid, run.id, { agentId, regenerateOf: replacesRunId });
  return { runId: run.id, conversationId };
}
