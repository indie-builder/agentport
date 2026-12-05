import * as C from '@agentport/core';
import { type Database, repo } from '@agentport/db';

const sec = repo.security;
type Dec = C.ContentPolicyDecision;
type OutIn = Record<'agentId' | 'runId', string | null> & {
  db: Database;
  sourceId: string;
  args: Record<string, unknown>;
};

export async function checkOutboundToolArgs(inp: OutIn) {
  const { db, agentId, runId, sourceId, args } = inp;
  const all = await sec.listEnabledContentPolicies(db, agentId);
  const policies = all.filter((p) => p.direction === 'outbound');
  if (policies.length === 0) return { blocked: false, args };
  const decs: Dec[] = [];
  const scan = (text: string, esc = false) => {
    const d = C.evaluateContentPolicy({ text, policies, agentId, direction: 'outbound' });
    if (d.policy === null || d.action === 'allow') return null;
    if (esc && d.action === 'redact') d.action = 'block';
    decs.push(d);
    return d;
  };
  const rwObj = (o: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o)) {
      scan(k, true);
      out[k] = rw(v);
    }
    return out;
  };
  const rw = (v: unknown): unknown => {
    if (typeof v === 'string') return scan(v)?.text ?? v;
    if (typeof v === 'number') {
      scan(String(v), true);
      return v;
    }
    if (Array.isArray(v)) return v.map(rw);
    return v !== null && typeof v === 'object' ? rwObj(v as Record<string, unknown>) : v;
  };
  const scanned = rwObj(args);
  const pick = (b: Dec | null, c: Dec) =>
    !b || C.ACTION_RANK[c.action] > C.ACTION_RANK[b.action] ? c : b;
  const top = decs.reduce<Dec | null>(pick, null);
  if (!top?.policy) return { blocked: false, args };
  const action = top.action === 'redact' ? ('redact' as const) : ('block' as const);
  const blocked = action === 'block';
  const { id: policyId, name: policyName, version: policyVersion } = top.policy;
  const actor = agentId ?? 'system';
  const b1 = { policyId, policyName, runId };
  const b2 = { ...b1, policyVersion, direction: 'outbound' as const, action, sourceId };
  const b3 = {
    sourceKind: 'model_request' as const,
    actor: agentId,
    matchDigest: top.matchDigest ?? '',
  };
  const snippet = '[REDACTED]';
  await db.transaction(async (tx) => {
    const ev = await sec.createPolicyEvent(tx, { ...b2, ...b3, snippet });
    if (blocked) {
      const subjectKind = agentId === null ? ('user' as const) : ('agent' as const);
      const v1 = { ...b1, eventId: ev.id, subjectKind, subjectId: actor };
      await sec.createViolationCase(tx, { ...v1, severity: 'high', summary: snippet });
    }
    const actorKind = agentId === null ? ('service' as const) : ('agent' as const);
    const audAct = blocked ? 'policy.blocked' : 'policy.redacted';
    const a1 = { actor, actorKind, action: audAct, target: ev.id, status: 'ok' as const };
    const input = { policyId, direction: 'outbound', sourceId };
    await repo.audit.writeAuditInTx(tx, { ...a1, input });
  });
  return { blocked, args: blocked ? args : scanned };
}
