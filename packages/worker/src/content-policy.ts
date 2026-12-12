import { ACTION_RANK, type ContentPolicyDecision, evaluateContentPolicy } from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import { type Database, repo } from '@agentport/db';

const JSON_TOKEN_RE = /("(?:[^"\\]|\\.)*")(\s*:)?|[{}[\]]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/g;
type HitMeta = {
  sourceKind: 'run_prompt' | 'model_request';
  sourceId: string;
  subject: { kind: 'agent' | 'user'; id: string };
  direction?: 'inbound' | 'outbound';
  runId?: string;
  destination?: string;
  snippet?: string;
};

async function recordPolicyHit(db: Database, hit: ContentPolicyDecision, meta: HitMeta) {
  if (!hit.policy || hit.action === 'allow') return null;
  const { policy } = hit;
  const { sourceKind, sourceId, runId, destination, subject } = meta;
  const [direction, snippet] = [meta.direction ?? policy.direction, meta.snippet ?? hit.snippet];
  const action = hit.action === 'require_approval' ? 'block' : hit.action;
  const runOpt = runId === undefined ? {} : { runId };
  const base = { policyId: policy.id, policyName: policy.name, ...runOpt };
  await db.transaction(async (tx) => {
    const actorOpt = sourceKind === 'model_request' || subject.kind === 'user' ? { actor: subject.id } : {};
    const destOpt = destination === undefined ? {} : { destination };
    const event = await repo.security.createPolicyEvent(tx, {
      ...base,
      policyVersion: policy.version,
      direction,
      action,
      sourceKind,
      sourceId,
      ...actorOpt,
      matchDigest: hit.matchDigest ?? '',
      snippet,
      ...destOpt,
    });
    if (action === 'block') {
      const v = {
        ...base,
        eventId: event.id,
        subjectKind: subject.kind,
        subjectId: subject.id,
        severity: 'high' as const,
        summary: snippet,
      };
      await repo.security.createViolationCase(tx, v);
    }
    const auditAction = action === 'block' ? 'policy.blocked' : 'policy.redacted';
    await repo.audit.writeAuditInTx(tx, {
      actor: subject.id,
      ...(subject.kind === 'agent' && { actorKind: 'agent' as const }),
      action: auditAction,
      target: event.id,
      input: { policyId: policy.id, direction, ...runOpt },
      status: 'ok',
    });
  });
  return action;
}

export async function checkRunPromptPolicy(
  db: Database,
  input: { agentId: string; prompt: string; sourceId: string; subject: { kind: 'agent' | 'user'; id: string } },
): Promise<string | null> {
  const { agentId, prompt, sourceId, subject } = input;
  const policies = await repo.security.listEnabledContentPolicies(db, agentId);
  const hit = evaluateContentPolicy({ text: prompt, policies, agentId, direction: 'inbound' });
  const action = await recordPolicyHit(db, hit, { sourceKind: 'run_prompt', sourceId, destination: sourceId, subject });
  return action === 'block' ? null : hit.text;
}

export type EnabledContentPolicies = Awaited<ReturnType<typeof repo.security.listEnabledContentPolicies>>;

export async function checkOutboundPolicy(
  db: Database,
  _logger: Logger,
  input: {
    agentId: string;
    runId: string;
    text: string;
    sourceId: string;
    originalText?: string;
    policies?: EnabledContentPolicies;
  },
) {
  const { agentId, runId, sourceId, text } = input;
  const loaded = input.policies ?? (await repo.security.listEnabledContentPolicies(db, agentId));
  const policies = loaded.filter((p) => p.direction === 'outbound');
  if (!policies.length) return { blocked: false, text };

  const evalOut = (t: string) => evaluateContentPolicy({ text: t, policies, agentId, direction: 'outbound' });
  const orig = evalOut(input.originalText ?? text);
  if (
    input.originalText === undefined &&
    orig.action === 'allow' &&
    !text.includes('\\u') &&
    !text.includes('\\/') &&
    policies.every(
      (p) =>
        p.matchType === 'secret' ||
        p.matchType === 'pii' ||
        (p.matchType === 'keyword' && !/[\n\r\t"\\]/.test(p.pattern)) ||
        (p.matchType === 'regex' && !/[\^$]/.test(p.pattern) && !text.includes('\\')),
    ) &&
    (!text.includes('\\') || evalOut(text.replace(/\\(?:\\|[nrtbf])/g, ' ')).action === 'allow')
  )
    return { blocked: false, text };
  let strongest: ContentPolicyDecision | undefined =
    orig.policy !== null && (orig.action === 'block' || orig.action === 'require_approval') ? orig : undefined;
  let body = text;
  if (!strongest) {
    let [depth, modelValue] = [0, false];
    body = text.replace(JSON_TOKEN_RE, (token: string, quoted: string | undefined, colon: string | undefined) => {
      const isModelVal = modelValue;
      modelValue = false;
      if (token === '{' || token === '[') return (depth++, token);
      if (token === '}' || token === ']') return (depth--, token);
      const value: string = quoted === undefined ? token : JSON.parse(quoted);
      modelValue = depth === 1 && colon !== undefined && value === 'model';
      const d = evalOut(value);
      if (d.action === 'allow') return token;
      if (d.action === 'redact' && (quoted === undefined || colon !== undefined || isModelVal)) d.action = 'block';
      if (!strongest || ACTION_RANK[d.action] > ACTION_RANK[strongest.action]) strongest = d;
      return d.action === 'redact' ? JSON.stringify(d.text) : token;
    });
  }
  const meta: HitMeta = {
    direction: 'outbound',
    sourceKind: 'model_request',
    sourceId,
    runId,
    subject: { kind: 'agent', id: agentId },
    snippet: '[REDACTED]',
  };
  const action = strongest ? await recordPolicyHit(db, strongest, meta) : null;
  return { blocked: action === 'block', text: action === null ? text : action === 'block' ? '' : body };
}
