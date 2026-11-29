import type { EvalJudgeMode, PublicRunQuestion, RunStep } from '@agentport/shared';
import { isRecord } from './record.js';

export interface EvalCaseSnapshot {
  id: string;
  name: string;
  prompt: string;
  expectation: string;
  judgeMode: EvalJudgeMode;
  expectedTools?: string[] | null;
  forbiddenTools?: string[] | null;
}
export interface EvalResultRow {
  caseId: string | null;
  name: string;
  prompt: string;
  expectation: string;
  passed: boolean;
  output: string;
  judgeReason: string | null;
  runId: string | null;
}
export interface StoredEvalResult extends EvalResultRow {
  id: string;
  caseSnapshot: EvalCaseSnapshot | null;
}
export type EvalComparisonStatus =
  | 'improved'
  | 'regressed'
  | 'unchanged'
  | 'changed_inputs'
  | 'base_only'
  | 'head_only'
  | 'unverified';
export interface EvalComparisonRow {
  key: string;
  status: EvalComparisonStatus;
  base: EvalResultRow | null;
  head: EvalResultRow | null;
}

export function toPublicResult(row: StoredEvalResult): EvalResultRow {
  const { id: _id, caseSnapshot: _snap, ...publicRow } = row;
  return publicRow;
}

export function snapshotInputs(row: Pick<StoredEvalResult, 'caseSnapshot'>) {
  const s = row.caseSnapshot;
  return s === null
    ? null
    : {
        prompt: s.prompt,
        expectation: s.expectation,
        judgeMode: s.judgeMode ?? 'contains',
        expectedTools: [...new Set(s.expectedTools ?? [])].sort(),
        forbiddenTools: [...new Set(s.forbiddenTools ?? [])].sort(),
      };
}

export function comparePair(
  key: string,
  base: StoredEvalResult,
  head: StoredEvalResult,
): EvalComparisonRow {
  const [b, h] = [snapshotInputs(base), snapshotInputs(head)];
  const changed =
    b !== null &&
    h !== null &&
    (b.prompt !== h.prompt ||
      b.expectation !== h.expectation ||
      b.judgeMode !== h.judgeMode ||
      b.expectedTools.join('\0') !== h.expectedTools.join('\0') ||
      b.forbiddenTools.join('\0') !== h.forbiddenTools.join('\0'));
  const status: EvalComparisonStatus =
    b === null || h === null
      ? 'unverified'
      : changed
        ? 'changed_inputs'
        : base.passed === head.passed
          ? 'unchanged'
          : head.passed
            ? 'improved'
            : 'regressed';
  return { key, status, base: toPublicResult(base), head: toPublicResult(head) };
}

export function compareResults(
  baseRows: StoredEvalResult[],
  headRows: StoredEvalResult[],
): EvalComparisonRow[] {
  const group = (list: StoredEvalResult[]) => {
    const groups = new Map<string, StoredEvalResult[]>();
    const loose: StoredEvalResult[] = [];
    for (const row of list) {
      const k = row.caseSnapshot?.id ?? row.caseId;
      if (k === null) loose.push(row);
      else groups.set(k, [...(groups.get(k) ?? []), row]);
    }
    return { groups, loose };
  };
  const [base, head] = [group(baseRows), group(headRows)];
  const rows: EvalComparisonRow[] = [];
  const push = (
    side: 'base' | 'head',
    r: StoredEvalResult,
    key = `${side}:${r.id}`,
    status: EvalComparisonStatus = 'unverified',
  ) =>
    rows.push({
      key,
      status,
      base: side === 'base' ? toPublicResult(r) : null,
      head: side === 'head' ? toPublicResult(r) : null,
    });
  for (const r of base.loose) push('base', r);
  for (const [key, bg] of base.groups) {
    const hg = head.groups.get(key) ?? [];
    if (bg.length > 1 || hg.length > 1) {
      for (const r of bg) push('base', r);
      for (const r of hg) push('head', r);
    } else if (bg[0] !== undefined) {
      if (hg[0] === undefined) push('base', bg[0], key, 'base_only');
      else rows.push(comparePair(key, bg[0], hg[0]));
    }
  }
  for (const r of head.loose) push('head', r);
  for (const [key, hg] of head.groups) {
    if (base.groups.has(key)) continue;
    const status: EvalComparisonStatus = hg.length > 1 ? 'unverified' : 'head_only';
    for (const r of hg) push('head', r, hg.length > 1 ? `head:${r.id}` : key, status);
  }
  return rows;
}

export function messageText(content: unknown): string | null {
  if (Array.isArray(content)) {
    const parts = (content as unknown[]).flatMap((part) =>
      isRecord(part) && part.type === 'text' && typeof part.text === 'string' ? [part.text] : [],
    );
    return parts.length > 0 ? parts.join('\n') : null;
  }
  return isRecord(content) && typeof content.text === 'string' ? content.text : null;
}

export function mergeToolSteps(steps: RunStep[]): RunStep[] {
  const merged: RunStep[] = [];
  const byToolUse = new Map<string, Extract<RunStep, { kind: 'tool' }>>();
  for (const step of steps) {
    if (step.kind !== 'tool' || step.toolUseId === null) {
      merged.push(step);
      continue;
    }
    const existing = byToolUse.get(step.toolUseId);
    if (!existing) {
      const copy = { ...step };
      byToolUse.set(step.toolUseId, copy);
      merged.push(copy);
      continue;
    }
    if (step.result !== undefined) existing.result = step.result;
    if (step.content !== null && step.content !== undefined) existing.content = step.content;
    if (step.question !== undefined) existing.question = step.question;
  }
  return merged;
}

const strOrNull = (value: unknown) => (typeof value === 'string' ? value : null);
export function toStep(message: {
  id?: string;
  role: string;
  content: unknown;
  createdAt: Date;
}): RunStep | null {
  const content = isRecord(message.content) ? message.content : null;
  const at = message.createdAt.toISOString();
  const text = messageText(message.content);
  const messageId = message.id === undefined ? {} : { messageId: message.id };
  if (message.role === 'user' && text !== null) return { kind: 'user', at, text, ...messageId };
  if (message.role === 'assistant' && content?.type === 'text' && text !== null)
    return { kind: 'assistant', at, text, ...messageId };
  if (
    message.role === 'tool' &&
    (content?.type === 'tool_use' || content?.type === 'tool_result')
  ) {
    const isUse = content.type === 'tool_use';
    const question = isRecord(content.question)
      ? (content.question as PublicRunQuestion)
      : undefined;
    return {
      kind: 'tool',
      at,
      name: strOrNull(content.name),
      toolUseId: strOrNull(isUse ? content.id : content.toolUseId),
      content: isUse ? content.input : null,
      ...(isUse ? {} : { result: content.content }),
      parentToolUseId: strOrNull(content.parentToolUseId),
      ...(question !== undefined && { question }),
    };
  }
  return null;
}

export type ReviewWindow<T> =
  | { kind: 'ok'; from: number; through: number; messages: T[] }
  | { kind: 'missing'; anchor: 'from' | 'through'; messageId: string };
export const reviewAnchorMissingMessage = (anchor: 'from' | 'through') =>
  anchor === 'from' ? '审核起点消息不在会话中' : '审核终点消息不在会话中';

export function selectReviewWindow<T extends { id: string; role: string; text: string }>(
  messages: T[],
  anchors: { fromMessageId?: string | undefined; throughMessageId?: string | undefined },
): ReviewWindow<T> {
  const findAnchor = (id: string | undefined) =>
    id === undefined ? undefined : messages.findIndex((m) => m.id === id);
  const fromIdx = findAnchor(anchors.fromMessageId);
  if (fromIdx !== undefined && fromIdx < 0)
    return { kind: 'missing', anchor: 'from', messageId: anchors.fromMessageId ?? '' };
  const throughIdx = findAnchor(anchors.throughMessageId);
  if (throughIdx !== undefined && throughIdx < 0)
    return { kind: 'missing', anchor: 'through', messageId: anchors.throughMessageId ?? '' };
  const [from, through] = [
    fromIdx ?? 0,
    throughIdx === undefined ? messages.length : throughIdx + 1,
  ];
  return {
    kind: 'ok',
    from,
    through,
    messages: messages
      .slice(from, through)
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.text !== ''),
  };
}
