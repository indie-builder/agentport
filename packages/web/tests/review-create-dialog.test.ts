/// <reference types="bun" />
import { describe, expect, it, mock } from 'bun:test';

import type { MemoryReview } from '@agentport/shared';

import type { AgentSummary } from '../src/lib/api.js';

await mock.module('virtual:orpc-routes', () => ({
  errorCodes: [],
  orpcRoutes: {},
  statusErrorCodes: {},
}));

const { allowedReviewSourceAgents, buildReviewDialogDefaults, nextReviewSourceState, resolveReviewSourceAgentId } =
  await import('../src/components/memory/review-create-dialog.js');

const mkAgent = (
  id: string,
  overrides: Partial<Pick<AgentSummary, 'name' | 'enabled' | 'parentId'>> = {},
): AgentSummary => ({
  id,
  name: overrides.name ?? id,
  description: '',
  enabled: overrides.enabled ?? true,
  isDefault: false,
  createdBy: 'usr_1',
  ownerBusinessId: 'biz_1',
  role: '专家',
  slug: id,
  parentId: overrides.parentId ?? null,
  createdAt: '2026-01-01T00:00:00.000Z',
  serverIds: [],
  skillIds: [],
  tags: [],
  isFavorite: false,
  visibility: 'private',
});

const parent = mkAgent('parent_1', { name: 'Parent Expert' });
const sub = mkAgent('sub_1', { name: 'Child Subagent', parentId: 'parent_1' });
const siblingSub = mkAgent('sub_2', { name: 'Sibling Subagent', parentId: 'parent_1' });
const otherRoot = mkAgent('root_2', { name: 'Other Root' });
const disabledRoot = mkAgent('disabled_root', { name: 'Disabled Root', enabled: false });
const disabledParent = mkAgent('disabled_parent', { name: 'Disabled Parent', enabled: false });
const subWithDisabledParent = mkAgent('sub_orphan', {
  name: 'Sub With Disabled Parent',
  parentId: 'disabled_parent',
});

const agents: AgentSummary[] = [
  sub,
  siblingSub,
  parent,
  otherRoot,
  disabledRoot,
  disabledParent,
  subWithDisabledParent,
];

describe('allowedReviewSourceAgents', () => {
  it('returns all enabled agents for personal target', () => {
    expect(allowedReviewSourceAgents(agents, 'personal', 'sub_1').map((a) => a.id)).toEqual([
      'sub_1',
      'sub_2',
      'parent_1',
      'root_2',
      'sub_orphan',
    ]);
  });

  it('returns only the target itself for a root expert target', () => {
    expect(allowedReviewSourceAgents(agents, 'agent_memory', 'parent_1').map((a) => a.id)).toEqual(['parent_1']);
    expect(allowedReviewSourceAgents(agents, 'agent_rule', 'root_2').map((a) => a.id)).toEqual(['root_2']);
    expect(allowedReviewSourceAgents(agents, 'agent_memory', 'disabled_root')).toEqual([]);
  });

  it('places enabled parent first and subagent second for a subagent target', () => {
    expect(allowedReviewSourceAgents(agents, 'agent_memory', 'sub_1').map((a) => a.id)).toEqual(['parent_1', 'sub_1']);
    expect(allowedReviewSourceAgents(agents, 'agent_rule', 'sub_1').map((a) => a.id)).toEqual(['parent_1', 'sub_1']);
  });

  it('falls back to subagent itself when its parent is disabled', () => {
    expect(allowedReviewSourceAgents(agents, 'agent_memory', 'sub_orphan').map((a) => a.id)).toEqual(['sub_orphan']);
  });

  it('falls back to all enabled agents when targetAgentId is unknown', () => {
    expect(allowedReviewSourceAgents(agents, 'agent_memory', 'missing_id').map((a) => a.id)).toEqual([
      'sub_1',
      'sub_2',
      'parent_1',
      'root_2',
      'sub_orphan',
    ]);
  });

  it('deduplicates when target references itself as parent', () => {
    const selfParent = mkAgent('self_1', { parentId: 'self_1' });
    expect(allowedReviewSourceAgents([selfParent], 'agent_memory', 'self_1').map((a) => a.id)).toEqual(['self_1']);
  });
});

describe('resolveReviewSourceAgentId', () => {
  it('returns fallbackAgentId for personal target', () => {
    expect(resolveReviewSourceAgentId(agents, 'personal', 'sub_1', 'root_2')).toBe('root_2');
  });

  it('resolves to target itself for a root expert target', () => {
    expect(resolveReviewSourceAgentId(agents, 'agent_memory', 'root_2', 'parent_1')).toBe('root_2');
  });

  it('defaults to enabled parent expert for a subagent target', () => {
    expect(resolveReviewSourceAgentId(agents, 'agent_memory', 'sub_1', 'root_2')).toBe('parent_1');
    expect(resolveReviewSourceAgentId(agents, 'agent_rule', 'sub_2', 'root_2')).toBe('parent_1');
  });

  it('falls back to subagent itself when parent is disabled', () => {
    expect(resolveReviewSourceAgentId(agents, 'agent_memory', 'sub_orphan', 'root_2')).toBe('sub_orphan');
  });

  it('falls back cleanly when targetAgentId is unknown or no agents are enabled', () => {
    expect(resolveReviewSourceAgentId(agents, 'agent_memory', 'missing_id', 'root_2')).toBe('sub_1');
    expect(resolveReviewSourceAgentId([disabledRoot], 'agent_memory', 'disabled_root', 'fallback_1')).toBe(
      'disabled_root',
    );
    expect(resolveReviewSourceAgentId([], 'agent_memory', '', 'fallback_1')).toBe('fallback_1');
  });
});

const mkSeed = (
  target: MemoryReview['target'],
  sources: { conversationId: string; title: string; messageCount: number; agentId: string | null }[],
) => ({
  runId: 'run_1',
  modelAgentId: 'parent_1',
  createdAt: '2026-01-01T00:00:00.000Z',
  appliedChangeId: null,
  costUsd: null,
  error: null,
  decision: 'pending' as const,
  target,
  status: 'succeeded' as const,
  sources,
  before: { content: null, globs: null, index: null },
  proposal: null,
});

describe('buildReviewDialogDefaults', () => {
  it('preserves subagent real source agentId on re-generation and prunes it when switching target to parent', () => {
    const seed = mkSeed({ kind: 'agent_memory', agentId: 'sub_1', name: 'MEMORY.md' }, [
      { conversationId: 'conv_child', title: 'Child conv', messageCount: 4, agentId: 'sub_1' },
    ]);
    const defaults = buildReviewDialogDefaults(agents, null, seed);
    expect(defaults.sourceExpertId).toBe('sub_1');
    expect(defaults.sources).toEqual([{ conversationId: 'conv_child', title: 'Child conv', agentId: 'sub_1' }]);

    const switched = nextReviewSourceState(
      agents,
      'agent_memory',
      'parent_1',
      defaults.sourceExpertId,
      defaults.sources,
      true,
    );
    expect(switched.sources).toEqual([]);
    expect(switched.sourceExpertId).toBe('parent_1');
  });

  it('preserves parent source agentId on subagent review re-generation', () => {
    const seed = mkSeed({ kind: 'agent_rule', agentId: 'sub_1', slug: 'style-rule' }, [
      { conversationId: 'conv_parent', title: 'Parent conv', messageCount: 3, agentId: 'parent_1' },
    ]);
    const defaults = buildReviewDialogDefaults(agents, null, seed);
    expect(defaults.sourceExpertId).toBe('parent_1');
    expect(defaults.sources).toEqual([{ conversationId: 'conv_parent', title: 'Parent conv', agentId: 'parent_1' }]);
  });

  it('defaults fresh dialog with defaultAgentId=sub_1 to personal target and sub_1, while subagent seed without source agentId falls back to parent_1', () => {
    const fresh = buildReviewDialogDefaults(agents, 'sub_1', null);
    expect(fresh.targetKind).toBe('personal');
    expect(fresh.targetAgentId).toBe('sub_1');
    expect(fresh.sourceExpertId).toBe('sub_1');
    expect(fresh.sources).toEqual([]);

    const subSeedWithoutAgentId = mkSeed({ kind: 'agent_memory', agentId: 'sub_1', name: 'MEMORY.md' }, [
      { conversationId: 'conv_legacy', title: 'Legacy conv', messageCount: 2, agentId: null },
    ]);
    const legacyDefaults = buildReviewDialogDefaults(agents, 'sub_1', subSeedWithoutAgentId);
    expect(legacyDefaults.sourceExpertId).toBe('parent_1');
    expect(legacyDefaults.sources).toEqual([
      { conversationId: 'conv_legacy', title: 'Legacy conv', agentId: 'parent_1' },
    ]);
  });
});

describe('nextReviewSourceState', () => {
  it('preserves sourceExpertId and selected subagent source across agent_memory -> personal -> agent_memory round trip', () => {
    const selected = [{ conversationId: 'conv_child', title: 'Child conv', agentId: 'sub_1' }];
    const toPersonal = nextReviewSourceState(agents, 'personal', 'sub_1', 'sub_1', selected, false);
    expect(toPersonal.sourceExpertId).toBe('sub_1');
    expect(toPersonal.sources).toEqual(selected);

    const backToAgent = nextReviewSourceState(
      agents,
      'agent_memory',
      'sub_1',
      toPersonal.sourceExpertId,
      toPersonal.sources,
      false,
    );
    expect(backToAgent.sourceExpertId).toBe('sub_1');
    expect(backToAgent.sources).toEqual(selected);
  });

  it('prunes subagent conversation and switches sourceExpertId to parent when targetAgentId changes from sub to parent', () => {
    const selected = [{ conversationId: 'conv_child', title: 'Child conv', agentId: 'sub_1' }];
    const next = nextReviewSourceState(agents, 'agent_memory', 'parent_1', 'sub_1', selected, true);
    expect(next.sources).toEqual([]);
    expect(next.sourceExpertId).toBe('parent_1');
  });

  it('switches to parent when targetAgentId changes to a subagent with no selected sources', () => {
    const next = nextReviewSourceState(agents, 'agent_memory', 'sub_1', 'parent_1', [], true);
    expect(next.sources).toEqual([]);
    expect(next.sourceExpertId).toBe('parent_1');
  });

  it('yields empty sourceExpertId and prunes disallowed sources for a disabled-only target', () => {
    const selected = [{ conversationId: 'conv_child', title: 'Child conv', agentId: 'sub_1' }];
    const next = nextReviewSourceState(agents, 'agent_memory', 'disabled_root', 'sub_1', selected, true);
    expect(next.sources).toEqual([]);
    expect(next.sourceExpertId).toBe('');
  });
});
