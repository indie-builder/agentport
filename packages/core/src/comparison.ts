import type { EvalJudgeMode } from '@agentport/shared';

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
  const snap = row.caseSnapshot;
  return snap === null
    ? null
    : {
        prompt: snap.prompt,
        expectation: snap.expectation,
        judgeMode: snap.judgeMode ?? 'contains',
        expectedTools: [...new Set(snap.expectedTools ?? [])].sort(),
        forbiddenTools: [...new Set(snap.forbiddenTools ?? [])].sort(),
      };
}

export function comparePair(
  key: string,
  base: StoredEvalResult,
  head: StoredEvalResult,
): EvalComparisonRow {
  const b = snapshotInputs(base);
  const h = snapshotInputs(head);
  if (b === null || h === null) {
    return { key, status: 'unverified', base: toPublicResult(base), head: toPublicResult(head) };
  }
  const changed =
    b.prompt !== h.prompt ||
    b.expectation !== h.expectation ||
    b.judgeMode !== h.judgeMode ||
    b.expectedTools.join('\u0000') !== h.expectedTools.join('\u0000') ||
    b.forbiddenTools.join('\u0000') !== h.forbiddenTools.join('\u0000');
  const status: EvalComparisonStatus = changed
    ? 'changed_inputs'
    : base.passed === head.passed
      ? 'unchanged'
      : head.passed
        ? 'improved'
        : 'regressed';
  return { key, status, base: toPublicResult(base), head: toPublicResult(head) };
}

function groupRows(rows: StoredEvalResult[]) {
  const groups = new Map<string, StoredEvalResult[]>();
  const loose: StoredEvalResult[] = [];
  for (const row of rows) {
    const key = row.caseSnapshot?.id ?? row.caseId;
    if (key === null) loose.push(row);
    else {
      const list = groups.get(key) ?? [];
      list.push(row);
      groups.set(key, list);
    }
  }
  return { groups, loose };
}

export function compareResults(
  baseRows: StoredEvalResult[],
  headRows: StoredEvalResult[],
): EvalComparisonRow[] {
  const base = groupRows(baseRows);
  const head = groupRows(headRows);
  const rows: EvalComparisonRow[] = base.loose.map((row) => ({
    key: `base:${row.id}`,
    status: 'unverified',
    base: toPublicResult(row),
    head: null,
  }));

  for (const [key, baseGroup] of base.groups) {
    const headGroup = head.groups.get(key) ?? [];
    if (baseGroup.length > 1 || headGroup.length > 1) {
      for (const r of baseGroup)
        rows.push({
          key: `base:${r.id}`,
          status: 'unverified',
          base: toPublicResult(r),
          head: null,
        });
      for (const r of headGroup)
        rows.push({
          key: `head:${r.id}`,
          status: 'unverified',
          base: null,
          head: toPublicResult(r),
        });
      continue;
    }
    const [baseResult] = baseGroup;
    if (baseResult === undefined) continue;
    const [headResult] = headGroup;
    rows.push(
      headResult === undefined
        ? { key, status: 'base_only', base: toPublicResult(baseResult), head: null }
        : comparePair(key, baseResult, headResult),
    );
  }

  for (const row of head.loose) {
    rows.push({
      key: `head:${row.id}`,
      status: 'unverified',
      base: null,
      head: toPublicResult(row),
    });
  }
  for (const [key, headGroup] of head.groups) {
    if (base.groups.has(key)) continue;
    const status: EvalComparisonStatus = headGroup.length > 1 ? 'unverified' : 'head_only';
    for (const r of headGroup) {
      rows.push({
        key: headGroup.length > 1 ? `head:${r.id}` : key,
        status,
        base: null,
        head: toPublicResult(r),
      });
    }
  }
  return rows;
}
