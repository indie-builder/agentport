/// <reference types="bun" />
import { describe, expect, test } from 'bun:test';

import { compareResults, type StoredEvalResult } from '../src/policies.js';
import { renderWorkspace } from '../src/workspace.js';

describe('workspace data-domain kind handling', () => {
  const baseAgent = {
    slug: 'analyst',
    name: 'Analyst',
    model: 'claude-sonnet-5-5',
    systemPrompt: 'Help analyze data.',
    maxTurns: 10,
  };

  test('renders data-domain instructions only when server.kind is data_domain (ignores dd- name prefix)', () => {
    const httpNamedDd = renderWorkspace({
      agent: baseAgent,
      servers: [
        { name: 'dd-sales', kind: 'http', entry: { type: 'http', url: 'https://example.com/mcp', headers: {} } },
      ],
    });
    expect(httpNamedDd.claudeMd).not.toContain('## 数据域查询规范');

    const actualDataDomain = renderWorkspace({
      agent: baseAgent,
      servers: [
        { name: 'sales', kind: 'data_domain', entry: { type: 'http', url: 'https://example.com/mcp', headers: {} } },
      ],
    });
    expect(actualDataDomain.claudeMd).toContain('## 数据域查询规范');
  });
});

describe('eval compareResults with required caseSnapshot', () => {
  const mkRow = (
    id: string,
    caseId: string,
    passed: boolean,
    judgeMode: 'contains' | 'llm' = 'contains',
  ): StoredEvalResult => ({
    id,
    caseId,
    name: `case ${caseId}`,
    prompt: 'hello',
    expectation: 'world',
    passed,
    output: passed ? 'world' : 'nope',
    judgeReason: null,
    runId: null,
    caseSnapshot: { id: caseId, name: `case ${caseId}`, prompt: 'hello', expectation: 'world', judgeMode },
  });

  test('classifies improved, regressed, unchanged, and changed_inputs using strict judgeMode', () => {
    const rows = compareResults(
      [mkRow('r1', 'c1', false, 'contains'), mkRow('r2', 'c2', true, 'contains')],
      [mkRow('r3', 'c1', true, 'contains'), mkRow('r4', 'c2', true, 'llm')],
    );
    expect(rows.map((r) => [r.key, r.status])).toEqual([
      ['c1', 'improved'],
      ['c2', 'changed_inputs'],
    ]);
  });
});
