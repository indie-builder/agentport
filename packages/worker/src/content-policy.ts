import { type ContentPolicyDecision, evaluateContentPolicy } from '@agentport/core';
import { type Database, repo } from '@agentport/db';
import type { Logger } from 'pino';

async function recordPolicyHit(
  db: Database,
  input: {
    policy: NonNullable<ContentPolicyDecision['policy']>;
    direction: 'inbound' | 'outbound';
    action: 'block' | 'redact';
    sourceKind: 'run_prompt' | 'model_request';
    sourceId: string;
    runId?: string;
    destination?: string;
    subject: { kind: 'agent' | 'user'; id: string };
    matchDigest: string | null;
    snippet: string;
  },
) {
  const { policy, action, subject } = input;
  await db.transaction(async (tx) => {
    const event = await repo.security.createPolicyEvent(tx, {
      policyId: policy.id,
      policyName: policy.name,
      policyVersion: policy.version,
      direction: input.direction,
      action,
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
      ...(input.runId === undefined ? {} : { runId: input.runId }),
      ...(input.sourceKind === 'model_request' || subject.kind === 'user'
        ? { actor: subject.id }
        : {}),
      matchDigest: input.matchDigest ?? '',
      snippet: input.snippet,
      ...(input.destination === undefined ? {} : { destination: input.destination }),
    });
    if (action === 'block') {
      await repo.security.createViolationCase(tx, {
        policyId: policy.id,
        policyName: policy.name,
        eventId: event.id,
        ...(input.runId === undefined ? {} : { runId: input.runId }),
        subjectKind: subject.kind,
        subjectId: subject.id,
        severity: 'high',
        summary: input.snippet,
      });
    }
    await repo.audit.writeAuditInTx(tx, {
      actor: subject.id,
      ...(subject.kind === 'agent' ? { actorKind: 'agent' as const } : {}),
      action: action === 'block' ? 'policy.blocked' : 'policy.redacted',
      target: event.id,
      input: {
        policyId: policy.id,
        direction: input.direction,
        ...(input.runId === undefined ? {} : { runId: input.runId }),
      },
      status: 'ok',
    });
  });
}

export async function checkRunPromptPolicy(
  db: Database,
  input: {
    agentId: string;
    prompt: string;
    sourceId: string;
    subject: { kind: 'agent' | 'user'; id: string };
  },
): Promise<string | null> {
  const policies = await repo.security.listEnabledContentPolicies(db, input.agentId);
  const hit = evaluateContentPolicy({
    text: input.prompt,
    policies,
    agentId: input.agentId,
    direction: 'inbound',
  });
  if (hit.policy === null || hit.action === 'allow') return hit.text;
  const action = hit.action === 'require_approval' ? 'block' : hit.action;
  await recordPolicyHit(db, {
    policy: hit.policy,
    direction: hit.policy.direction,
    action,
    sourceKind: 'run_prompt',
    sourceId: input.sourceId,
    destination: input.sourceId,
    subject: input.subject,
    matchDigest: hit.matchDigest,
    snippet: hit.snippet,
  });
  return action === 'redact' ? hit.text : null;
}

const RANK = { allow: 0, redact: 1, require_approval: 2, block: 3 };

export async function checkOutboundPolicy(
  db: Database,
  _logger: Logger,
  input: { agentId: string; runId: string; text: string; sourceId: string; originalText?: string },
) {
  const { agentId, runId, sourceId, text } = input;
  const policies = (await repo.security.listEnabledContentPolicies(db, agentId)).filter(
    (p) => p.direction === 'outbound',
  );
  if (!policies.length) return { blocked: false, text };

  let strongest: ContentPolicyDecision | undefined;
  let body = text;
  const orig = evaluateContentPolicy({
    text: input.originalText ?? text,
    policies,
    agentId,
    direction: 'outbound',
  });
  if (orig.policy !== null && (orig.action === 'block' || orig.action === 'require_approval')) {
    strongest = orig;
  } else {
    let [depth, modelValue] = [0, false];
    body = text.replace(
      /("(?:[^"\\]|\\.)*")(\s*:)?|[{}[\]]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/g,
      (token: string, quoted: string | undefined, colon: string | undefined) => {
        const isModelVal = modelValue;
        modelValue = false;
        if (token === '{' || token === '[') {
          depth++;
          return token;
        }
        if (token === '}' || token === ']') {
          depth--;
          return token;
        }
        const value: string = quoted === undefined ? token : JSON.parse(quoted);
        modelValue = depth === 1 && colon !== undefined && value === 'model';
        const d = evaluateContentPolicy({ text: value, policies, agentId, direction: 'outbound' });
        if (d.action === 'allow') return token;
        if (d.action === 'redact' && (quoted === undefined || colon !== undefined || isModelVal))
          d.action = 'block';
        if (!strongest || RANK[d.action] > RANK[strongest.action]) strongest = d;
        return d.action === 'redact' ? JSON.stringify(d.text) : token;
      },
    );
  }
  if (strongest?.policy == null || strongest.action === 'allow') return { blocked: false, text };

  const action = strongest.action === 'require_approval' ? 'block' : strongest.action;
  await recordPolicyHit(db, {
    policy: strongest.policy,
    direction: 'outbound',
    action,
    sourceKind: 'model_request',
    sourceId,
    runId,
    subject: { kind: 'agent', id: agentId },
    matchDigest: strongest.matchDigest,
    snippet: '[REDACTED]',
  });
  return { blocked: action === 'block', text: action === 'block' ? '' : body };
}
