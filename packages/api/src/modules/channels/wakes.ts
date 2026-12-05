import * as C from '@agentport/core';
import { type Database, repo } from '@agentport/db';
import * as S from '@agentport/shared';
import type { Queue } from 'bullmq';
import type { Logger } from 'pino';
import type { RequestContext as Ctx } from '../../http/context.js';
import { AppError } from '../../http/errors.js';
import { getQueue } from '../../queue/producer.js';
import { cleanupQueuedRunEnqueue } from '../runs/enqueue.js';
import { enforceContentPolicy } from '../security/policy-gate.js';
import { pubChMsg } from './helpers.js';

const ch = repo.channels;
const [SWEEP_MS, MIN_AGE_MS, LEASE_MS, BATCH, MAX_ATT, STOP_MS] = [30e3, 5e3, 120e3, 20, 5, 5e3];
const WAKE_FAIL = '智能体启动失败，请重新 @ 该智能体。';
const AGENT_GONE = '该智能体已不在频道内，本条消息未执行。';
const ERR_NOTICE: Partial<Record<S.ErrorCode, string>> = {
  CONTENT_APPROVAL_REQUIRED:
    '消息需要外发审批，未发送给智能体。审批通过后请重新发送相同内容并 @ 智能体。',
  CONFLICT: '当前智能体正在处理上一轮消息，本条已保存；请等它结束后再 @ 继续。',
  AGENT_DISABLED: '该智能体已停用、归档或删除，本条消息未执行。',
  AGENT_BUDGET_EXCEEDED: '该智能体本月预算已用尽，本条消息未执行。',
  NOT_FOUND: AGENT_GONE,
};
type WakeCtx = {
  db: Database;
  log: Logger;
  queue: Queue<S.AgentRunJob>;
  workspacesDir: string;
  anthropicBaseUrl: string | undefined;
};
type WakeRow = repo.channels.ChannelWakeRow;
type WakeMsg = NonNullable<Awaited<ReturnType<typeof ch.getChannelWakeMessage>>>;
type WakeRes = { enqueued: number; skipped: number; retried: number; failed: number };
const ref = (w: WakeRow) => ({ id: w.id, claimedAt: w.claimedAt as Date });
const retryAt = (n: number) => new Date(Date.now() + Math.min(5_000 * 2 ** (n - 1), 300_000));
const notice = (x: WakeCtx, t: { channelId: string; agentId: string }, body: string) =>
  ch
    .postSystemMessage(x.db, { ...t, body })
    .then((n) => n && pubChMsg(x.log, t.channelId, ch.toChannelMessage(n)))
    .catch((err) => x.log.warn({ err, ...t }, 'channel wake notice failed'));
const skip = async (x: WakeCtx, w: WakeRow, msg?: string): Promise<'skipped'> => {
  if ((await ch.markChannelWakeSkipped(x.db, ref(w))) && msg) await notice(x, w, msg);
  return 'skipped';
};
const retry = async (x: WakeCtx, w: WakeRow, err: unknown): Promise<'retried'> => {
  const o = { ...ref(w), lastError: S.errorText(err), nextAttemptAt: retryAt(w.attempts) };
  await ch.markChannelWakeRetry(x.db, o);
  return 'retried';
};
const failW = async (x: WakeCtx, w: WakeRow, rid: string | null, err: string) => {
  const msg = 'channel wake queued run cleanup failed';
  if (rid) await cleanupQueuedRunEnqueue(x.db, x.log, rid, msg, { wakeId: w.id });
  if (await ch.markChannelWakeFailed(x.db, { ...ref(w), lastError: err }))
    await notice(x, w, WAKE_FAIL);
  return 'failed' as const;
};
type EnqRun = { id: string; conversationId: string; prompt: string };
async function copyAndEnqueue(x: WakeCtx, w: WakeRow, m: WakeMsg, slug: string, r: EnqRun) {
  const { channelId, channelMessageId: messageId, agentId } = w;
  const { id: runId, conversationId, prompt } = r;
  try {
    if (m.attachments.length) {
      const base = { root: x.workspacesDir, channelId, messageId, slug, conversationId };
      await C.copyChannelAttachmentsToConversation({ ...base, attachments: m.attachments });
    }
    const job = { runId, agentId, conversationId, prompt };
    await x.queue.add('run', job, S.runEnqueueOptions(runId));
  } catch (err) {
    return w.attempts >= MAX_ATT ? failW(x, w, runId, S.errorText(err)) : retry(x, w, err);
  }
  await ch.markChannelWakeEnqueued(x.db, ref(w));
  return 'enqueued' as const;
}
async function dispatchWake(x: WakeCtx, w: WakeRow): Promise<keyof WakeRes> {
  const { db, log, workspacesDir: root, anthropicBaseUrl } = x;
  const { channelId, channelMessageId, agentId } = w;
  const m = await ch.getChannelWakeMessage(db, channelMessageId);
  if (!m || m.channelArchivedAt !== null || m.authorBusinessId === null) return skip(x, w);
  const key = { channelId, channelMessageId, agentId };
  if (w.attempts > MAX_ATT) {
    const r = await ch.findChannelRunByTrigger(db, key);
    return failW(x, w, r?.status === 'queued' ? r.id : null, 'channel wake exceeded max attempts');
  }
  const ag = await repo.agents.getAgent(db, agentId);
  if (!ag) return skip(x, w, AGENT_GONE);
  const ex = await ch.findChannelRunByTrigger(db, key);
  if (ex) {
    if (ex.status === 'queued') return copyAndEnqueue(x, w, m, ag.slug, ex);
    await ch.markChannelWakeEnqueued(db, ref(w));
    return 'enqueued';
  }
  const chAg = { channelId, agentId };
  const bind = await ch.getChannelWakeBindingStatus(db, chAg);
  if (!bind) return skip(x, w, AGENT_GONE);
  if (bind.status !== 'active') return skip(x, w, '该智能体在频道内已断开，本条消息未执行。');
  const active = await ch.findActiveChannelRunForAgent(db, chAg);
  const readAtt = async (attachment: WakeMsg['attachments'][number]) => {
    const o = { root, channelId, messageId: channelMessageId, attachment };
    return (await C.readChannelAttachment(o)).data.toString('utf8');
  };
  const attTexts = await Promise.all(
    m.attachments.filter((a) => S.isTextAttachment(a.mimeType)).map(readAtt),
  );
  const actor = m.authorBusinessId;
  let adm: Awaited<ReturnType<typeof repo.chat.admitChatRun>>;
  let prompt: string;
  try {
    const targetRunId = m.attachments.length === 0 ? active?.id : undefined;
    const extraTexts = [...attTexts, ...m.attachments.map((a) => a.filename)];
    const attachments = m.attachments.map(({ filename, sha256 }) => ({ filename, sha256 }));
    const b1 = { db, log, requestId: `channel-wake:${w.id}`, actor, anthropicBaseUrl };
    const b2 = { agentId, channelId, origin: 'channel' as const, sourceId: channelMessageId };
    const b3 = { sourceKind: 'channel_message' as const, texts: [m.body] as [string], extraTexts };
    const payload = ([body]: [string, ...string[]]) => ({
      data: body,
      binding: { channelId, body, submittedBodyHash: C.sha256Hex(m.body), attachments },
    });
    const checkPol = (runId?: string) => {
      const cid = bind.conversationId;
      const sc = runId ? { runId } : cid ? { conversationId: cid } : {};
      return enforceContentPolicy({ ...b1, ...b2, ...b3, ...sc, payload });
    };
    let pol = await checkPol(targetRunId);
    if (targetRunId !== undefined) {
      const dest = C.providerRouteDestination(C.envProviderDestination(anthropicBaseUrl));
      const pApr = pol.approvalId !== null ? { consumePolicyApprovalId: pol.approvalId } : {};
      const ins1 = { runId: targetRunId, channelMessageId, body: pol.payload, createdBy: actor };
      const ins2 = { fallbackDestination: dest, wake: ref(w), ...pApr };
      const app = await repo.runs.createRunInstruction(db, { ...ins1, ...ins2 });
      if (app === 'enqueued') return 'enqueued';
      if (app === 'claim_lost') return 'skipped';
      pol = await checkPol();
    }
    prompt = pol.payload;
    const filterContext = pol.approvalId === null ? pol.filterChannelContext : () => null;
    const subject = { kind: 'user' as const, businessId: actor };
    const channel = { channelId, channelMessageId, filterContext };
    const av = ag.publishedVersion !== null ? { agentVersion: ag.publishedVersion } : {};
    const pa = pol.approvalId !== null ? { consumePolicyApprovalId: pol.approvalId } : {};
    const pe = pol.eventId !== null ? { policyEventId: pol.eventId } : {};
    const at = m.attachments.length ? { attachments: m.attachments } : {};
    const a1 = { agentId, message: prompt, subject, trigger: 'channel' as const, channel };
    adm = await repo.chat.admitChatRun(db, { ...a1, ...av, ...pa, ...pe, ...at });
  } catch (err) {
    if (err instanceof AppError) {
      const direct = err.code === 'CONTENT_BLOCKED' || err.code === 'BUDGET_EXCEEDED';
      return skip(x, w, direct ? err.message : (ERR_NOTICE[err.code] ?? WAKE_FAIL));
    }
    return retry(x, w, err);
  }
  const enq = { id: adm.run.id, conversationId: adm.conversationId, prompt };
  return copyAndEnqueue(x, w, m, ag.slug, enq);
}
type DispatchIn = WakeCtx & { channelMessageId?: string; minAgeMs?: number; limit?: number };
async function dispatchWakes(i: DispatchIn) {
  const res: WakeRes = { enqueued: 0, skipped: 0, retried: 0, failed: 0 };
  const [limit, minAgeMs, leaseMs] = [i.limit ?? BATCH, i.minAgeMs ?? 0, LEASE_MS];
  const cm = i.channelMessageId ? { channelMessageId: i.channelMessageId } : {};
  const claimed = await ch
    .claimChannelWakes(i.db, { limit, minAgeMs, leaseMs, ...cm })
    .catch((e) => {
      i.log.error({ err: e }, 'channel wake claim failed');
      return [];
    });
  for (const w of claimed) {
    try {
      res[await dispatchWake(i, w)] += 1;
    } catch (err) {
      i.log.error({ err, wakeId: w.id }, 'channel wake dispatch failed');
      const ok = () => {
        res.retried += 1;
      };
      const bad = (e: unknown) =>
        i.log.error({ err: e, wakeId: w.id }, 'channel wake retry mark failed');
      await retry(i, w, err).then(ok, bad);
    }
  }
  return res;
}
export const dispatchMessageWakes = (c: Ctx, channelMessageId: string) => {
  const { WORKSPACES_DIR: workspacesDir, ANTHROPIC_BASE_URL: anthropicBaseUrl } = c.config;
  const x = { db: c.db, log: c.log, queue: getQueue(), workspacesDir, anthropicBaseUrl };
  return dispatchWakes({ ...x, channelMessageId });
};
export function startChannelWakeSweeper(i: WakeCtx): () => Promise<void> {
  let inFlight: Promise<void> | null = null;
  let stopped = false;
  const tick = () => {
    if (stopped || inFlight) return inFlight ?? Promise.resolve();
    const onDone = (r: WakeRes) => {
      if (r.enqueued || r.skipped || r.retried || r.failed) i.log.info(r, 'channel wake sweep');
    };
    const onErr = (err: unknown) => i.log.error({ err }, 'channel wake sweep failed');
    const clear = () => {
      inFlight = null;
    };
    const p = dispatchWakes({ ...i, minAgeMs: MIN_AGE_MS, limit: BATCH });
    inFlight = p.then(onDone, onErr).finally(clear);
    return inFlight;
  };
  void tick();
  const timer = setInterval(() => void tick(), SWEEP_MS);
  timer.unref();
  return async () => {
    stopped = true;
    clearInterval(timer);
    if (!inFlight) return;
    let t: ReturnType<typeof setTimeout> | undefined;
    const wait = new Promise<void>((r) => {
      t = setTimeout(r, STOP_MS);
      t.unref();
    });
    await Promise.race([inFlight, wait]);
    clearTimeout(t);
  };
}
