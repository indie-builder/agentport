import { type ContentPolicyDecision, evaluateContentPolicy } from '@agentport/core';
import { type Database, repo } from '@agentport/db';
import type { Logger } from 'pino';

async function recordPolicyDecision(
  db: Database,
  input: {
    policy: NonNullable<ContentPolicyDecision['policy']>;
    direction: 'inbound' | 'outbound';
    action: 'block' | 'redact';
    sourceKind: 'run_prompt' | 'model_request';
    sourceId: string;
    runId?: string;
    actor?: string;
    auditActor: string;
    auditActorKind?: 'agent';
    matchDigest: string | null;
    snippet: string;
    subjectKind: 'agent' | 'user';
    subjectId: string;
    destination?: string;
    extraAuditInput?: Record<string, unknown>;
  },
): Promise<void> {
  await db.transaction(async (tx) => {
    const event = await repo.security.createPolicyEvent(tx, {
      policyId: input.policy.id,
      policyName: input.policy.name,
      policyVersion: input.policy.version,
      direction: input.direction,
      action: input.action,
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
      ...(input.runId === undefined ? {} : { runId: input.runId }),
      ...(input.actor === undefined ? {} : { actor: input.actor }),
      matchDigest: input.matchDigest ?? '',
      snippet: input.snippet,
      ...(input.destination === undefined ? {} : { destination: input.destination }),
    });
    if (input.action === 'block') {
      await repo.security.createViolationCase(tx, {
        policyId: input.policy.id,
        policyName: input.policy.name,
        eventId: event.id,
        ...(input.runId === undefined ? {} : { runId: input.runId }),
        subjectKind: input.subjectKind,
        subjectId: input.subjectId,
        severity: 'high',
        summary: input.snippet,
      });
    }
    await repo.audit.writeAuditInTx(tx, {
      actor: input.auditActor,
      ...(input.auditActorKind === undefined ? {} : { actorKind: input.auditActorKind }),
      action: input.action === 'block' ? 'policy.blocked' : 'policy.redacted',
      target: event.id,
      input: {
        policyId: input.policy.id,
        direction: input.direction,
        ...input.extraAuditInput,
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
  const { action, policy, snippet, matchDigest, text } = evaluateContentPolicy({
    text: input.prompt,
    policies,
    agentId: input.agentId,
    direction: 'inbound',
  });
  if (policy === null || action === 'allow') return text;

  const effectiveAction = action === 'require_approval' ? 'block' : action;
  await recordPolicyDecision(db, {
    policy,
    direction: policy.direction,
    action: effectiveAction,
    sourceKind: 'run_prompt',
    sourceId: input.sourceId,
    ...(input.subject.kind === 'user' ? { actor: input.subject.id } : {}),
    auditActor: input.subject.id,
    ...(input.subject.kind === 'agent' ? { auditActorKind: 'agent' as const } : {}),
    matchDigest,
    snippet,
    subjectKind: input.subject.kind,
    subjectId: input.subject.id,
    destination: input.sourceId,
  });
  return effectiveAction === 'redact' ? text : null;
}

export async function checkOutboundPolicy(
  db: Database,
  _logger: Logger,
  input: {
    agentId: string;
    runId: string;
    text: string;
    sourceId: string;
    originalText?: string;
  },
) {
  const { agentId, runId, sourceId, text } = input;
  const policies = (await repo.security.listEnabledContentPolicies(db, agentId)).filter(
    ({ direction }) => direction === 'outbound',
  );
  if (policies.length === 0) return { blocked: false, text };

  const rank = { allow: 0, redact: 1, require_approval: 2, block: 3 };
  let strongest: ContentPolicyDecision | undefined;
  let body = text;
  const original = evaluateContentPolicy({
    text: input.originalText ?? text,
    policies,
    agentId,
    direction: 'outbound',
  });
  if (
    original.policy !== null &&
    (original.action === 'block' || original.action === 'require_approval')
  ) {
    strongest = original;
  } else {
    let depth = 0;
    let modelValue = false;
    body = text.replace(
      /("(?:[^"\\]|\\.)*")(\s*:)?|[{}[\]]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/g,
      (token: string, quoted: string | undefined, colon: string | undefined) => {
        const isModelValue = modelValue;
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
        const isKey = colon !== undefined;
        modelValue = depth === 1 && isKey && value === 'model';
        const decision = evaluateContentPolicy({
          text: value,
          policies,
          agentId,
          direction: 'outbound',
        });
        if (decision.action === 'allow') return token;
        if (decision.action === 'redact' && (quoted === undefined || isKey || isModelValue)) {
          decision.action = 'block';
        }
        if (!strongest || rank[decision.action] > rank[strongest.action]) strongest = decision;
        return decision.action === 'redact' ? JSON.stringify(decision.text) : token;
      },
    );
  }
  if (strongest === undefined || strongest.policy === null || strongest.action === 'allow') {
    return { blocked: false, text };
  }

  const action = strongest.action === 'require_approval' ? 'block' : strongest.action;
  const blocked = action === 'block';
  await recordPolicyDecision(db, {
    policy: strongest.policy,
    direction: 'outbound',
    action,
    sourceKind: 'model_request',
    sourceId,
    runId,
    actor: agentId,
    auditActor: agentId,
    auditActorKind: 'agent',
    matchDigest: strongest.matchDigest,
    snippet: '[REDACTED]',
    subjectKind: 'agent',
    subjectId: agentId,
    extraAuditInput: { runId },
  });
  return { blocked, text: blocked ? '' : body };
}
