import * as C from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import { type Database, type DbHandle, repo, type Transaction } from '@agentport/db';
import type { PolicySourceKind } from '@agentport/shared';

import { publishUserEvent } from '../../queue/producer.js';

const [sec, TTL_MS] = [repo.security, 15 * 60 * 1000];
type Orig = 'chat' | 'regenerate' | 'channel' | 'trial' | 'mcp' | 'external' | 'schedule' | 'question';
type PolicyIn<T> = Record<'requestId' | 'actor' | 'agentId' | 'sourceId', string> &
  Partial<Record<'channelId' | 'runId' | 'conversationId', string>> & {
    db: Database;
    log: Logger;
    texts: [string, ...string[]];
    extraTexts?: string[];
    payload: (texts: [string, ...string[]]) => { data: T; binding: unknown };
    anthropicBaseUrl: string | undefined;
    origin?: Orig;
    sourceKind: PolicySourceKind;
  };

export async function enforceContentPolicy<T>(inp: PolicyIn<T>) {
  const { db, agentId, actor, origin, sourceKind, sourceId, requestId } = inp;
  const [runId, channelId] = [inp.runId ?? null, inp.channelId ?? null];
  const policies = await sec.listEnabledContentPolicies(db, agentId);
  const scan = (text: string) => C.evaluateContentPolicy({ text, policies, agentId, direction: 'inbound' });
  const [first, ...rest] = inp.texts;
  const [fS, rS, exS] = [scan(first), rest.map(scan), (inp.extraTexts ?? []).map(scan)];
  const top = [...rS, ...exS].reduce((b, r) => (C.ACTION_RANK[r.action] > C.ACTION_RANK[b.action] ? r : b), fS);
  const unmap = top.action === 'redact' ? exS.find((r) => r.action === 'redact') : undefined;
  const [dec, action] = [unmap ?? top, unmap === undefined ? top.action : ('require_approval' as const)];
  const texts: [string, ...string[]] = [fS.text, ...rS.map((r) => r.text)];
  const filterChannelContext = (text: string) => {
    const r = scan(text);
    return r.action === 'block' || r.action === 'require_approval' ? null : r.text;
  };
  const ok = (payload: T, approvalId: string | null, eventId: string | null) => ({
    payload,
    approvalId,
    eventId,
    filterChannelContext,
  });
  if (dec.policy === null || action === 'allow') return ok(inp.payload(texts).data, null, null);

  const { id: policyId, name: policyName, version: policyVersion, direction } = dec.policy;
  const run = inp.runId === undefined ? null : await repo.chat.getRun(db, inp.runId);
  const convId = run?.conversationId ?? inp.conversationId;
  let destination =
    (convId ? await sec.getApprovedPolicyApprovalForConversation(db, convId) : null)?.destination ?? null;
  if (destination === null) {
    let pid = run?.servedProviderId ?? run?.providerId ?? null;
    if (pid === null) {
      const ag = await repo.agents.getAgent(db, agentId);
      const pv = run?.model == null && origin !== 'trial' ? (ag?.publishedVersion ?? null) : null;
      const ver = pv !== null ? await repo.agents.getAgentVersion(db, agentId, pv) : null;
      const model = run?.model ?? ver?.definition?.agent.model ?? ag?.model ?? null;
      pid =
        (await repo.platform.selectProviderForModel(db, model)) ??
        (await repo.platform.selectProviderForModel(db, model, { allowExhausted: true }));
    }
    const prov = pid ? await repo.platform.getModelProvider(db, pid) : null;
    destination = C.providerRouteDestination(prov ?? C.envProviderDestination(inp.anthropicBaseUrl));
  }
  const c1 = { policyId, policyName, policyVersion, sourceKind, sourceId };
  const core = { ...c1, runId, channelId, destination };
  const mkEvt = async (h: DbHandle, act = action) => {
    const snippet = act === 'block' ? '[REDACTED]' : dec.snippet;
    return (
      await sec.createPolicyEvent(h, {
        ...core,
        direction,
        action: act,
        actor,
        matchDigest: dec.matchDigest ?? '',
        snippet,
      })
    ).id;
  };
  const record = async (tx: Transaction, audAct: string, viol: boolean, act = action) => {
    const id = await mkEvt(tx, act);
    if (viol) {
      const v1 = { policyId, policyName, eventId: id, runId, subjectKind: 'user' as const };
      await sec.createViolationCase(tx, {
        ...v1,
        subjectId: actor,
        severity: 'high',
        summary: `${policyName}：[REDACTED]`,
      });
    }
    const a1 = { actor, ...(origin === 'mcp' && { actorKind: 'service' as const }), action: audAct, target: id };
    await repo.audit.writeAuditInTx(tx, { ...a1, status: 'ok', requestId, input: { policyId, direction } });
    return id;
  };
  if (action === 'block' || (action === 'require_approval' && (origin === 'mcp' || origin === 'question'))) {
    await db.transaction((tx) => record(tx, 'policy.blocked', true, 'block'));
    C.fail('CONTENT_BLOCKED', C.CONTENT_BLOCKED_MESSAGE);
  }
  const { data: payload, binding } = inp.payload(texts);
  if (action === 'redact') return ok(payload, null, await db.transaction((tx) => record(tx, 'policy.redacted', false)));
  const payloadHash = C.sha256Hex(C.canonicalJson({ agentId, origin, runId: inp.runId, binding }));
  const { approval, eventId } = await db.transaction(async (tx) => {
    const req = { ...core, payloadHash, requestedBy: actor, expiresAt: new Date(Date.now() + TTL_MS) };
    const { approval: a, created } = await sec.findOrCreatePolicyApproval(tx, req);
    if (a.status === 'approved') return { approval: a, eventId: await mkEvt(tx) };
    if (!created || a.status !== 'pending') return { approval: a, eventId: null };
    return { approval: a, eventId: await record(tx, 'policy.approval_requested', true) };
  });
  if (approval.status === 'approved') return ok(payload, approval.id, eventId);
  if (eventId !== null) {
    const recs = await repo.governance.listAlertRecipientBusinessIds(db);
    const n1 = {
      kind: 'policy_approval' as const,
      title: '内容外发待审批',
      body: `命中策略「${policyName}」，请在安全运营中处理`,
    };
    const n = { ...n1, link: '/security?tab=approvals', sourceId: approval.id };
    await Promise.all(recs.map((businessId) => repo.notifications.createNotification(db, { ...n, businessId })));
    for (const businessId of recs) void publishUserEvent(businessId, { type: 'notification_unread' });
  }
  return failContentApprovalRequired(approval.id, '审批后重试同一消息');
}
export const failContentApprovalRequired = (resourceId: string, hint: string): never =>
  C.fail('CONTENT_APPROVAL_REQUIRED', '敏感内容外发需要审批', { resource: 'policy_approval', resourceId, hint });
