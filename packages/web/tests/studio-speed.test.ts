import { describe, expect, test } from 'bun:test';

import { AGENT_ROLES, type AuthMe } from '@agentport/shared';

import { computeLineDiff, diffStats } from '../src/components/line-diff.js';
import { isImeComposing } from '../src/lib/ime.js';
import { fetchAuthBootstrap, parseBootstrapPayload } from '../src/lib/queries/bootstrap.js';
import {
  AGENT_TEMPLATES,
  buildTemplateDraftPatch,
  formatAgentDiffSnapshot,
} from '../src/pages/agents/agent-templates.js';
import {
  DATA_DOMAIN_TABS,
  resolveDataDomainTab,
  sourceLanguageForPath,
} from '../src/pages/data-domains/data-domain-tabs.js';

const MOCK_AUTH_ME: Extract<AuthMe, { authenticated: true }> = {
  authenticated: true,
  user: { businessId: 'u-1', username: 'alice', name: 'Alice' },
  roles: [{ id: 'role_01', systemKey: 'admin', name: '管理员' }],
  grants: [{ permissionId: 'agents.read', scope: 'platform' }],
};

describe('auth bootstrap', () => {
  test('consumes 200 /api/bootstrap payload matching backend contract', async () => {
    const fetcher = (async () =>
      new Response(
        JSON.stringify({
          user: MOCK_AUTH_ME.user,
          roles: MOCK_AUTH_ME.roles,
          grants: MOCK_AUTH_ME.grants,
          permissions: ['agents.read'],
          unreadNotificationCount: 5,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch;

    const result = await fetchAuthBootstrap(undefined, fetcher);
    expect(result).toEqual({ me: MOCK_AUTH_ME, unreadCount: 5 });
  });

  test('returns unauthenticated on 401', async () => {
    const fetcher = (async () => new Response(null, { status: 401 })) as unknown as typeof fetch;
    const result = await fetchAuthBootstrap(undefined, fetcher);
    expect(result).toEqual({ me: { authenticated: false } });
  });

  test('propagates non-401 HTTP errors, network failures, and AbortError', async () => {
    const serverErrFetch = (async () => new Response('boom', { status: 500 })) as unknown as typeof fetch;
    await expect(fetchAuthBootstrap(undefined, serverErrFetch)).rejects.toThrow('HTTP 500');

    const brokenFetch = (async () => {
      throw new TypeError('network down');
    }) as unknown as typeof fetch;
    await expect(fetchAuthBootstrap(undefined, brokenFetch)).rejects.toThrow('network down');

    const abortErr = new DOMException('aborted', 'AbortError');
    const abortFetch = (async () => {
      throw abortErr;
    }) as unknown as typeof fetch;
    await expect(fetchAuthBootstrap(undefined, abortFetch)).rejects.toBe(abortErr);
  });

  test('parseBootstrapPayload rejects invalid payloads and legacy unreadCount-only fields', () => {
    expect(parseBootstrapPayload(null)).toBeNull();
    expect(parseBootstrapPayload({ authenticated: false })).toBeNull();
    expect(parseBootstrapPayload({ user: MOCK_AUTH_ME.user, unreadNotificationCount: 3 })).toBeNull();
    expect(
      parseBootstrapPayload({
        user: MOCK_AUTH_ME.user,
        roles: MOCK_AUTH_ME.roles,
        grants: MOCK_AUTH_ME.grants,
        unreadCount: 9,
      }),
    ).toEqual({ me: MOCK_AUTH_ME });
  });
});

describe('agent templates and publish diff snapshot', () => {
  test('ships 4 curated official templates with valid AGENT_ROLES and non-empty prompts', () => {
    expect(AGENT_TEMPLATES).toHaveLength(4);
    for (const tpl of AGENT_TEMPLATES) {
      expect((AGENT_ROLES as readonly string[]).includes(tpl.role)).toBe(true);
      const patch = buildTemplateDraftPatch(tpl);
      expect(patch.name.length).toBeGreaterThan(0);
      expect(patch.description.length).toBeGreaterThan(0);
      expect(patch.tags.length).toBeGreaterThan(0);
      expect(patch.systemPrompt).toContain('# 角色与职责');
    }
  });

  test('formatAgentDiffSnapshot surfaces prompt and config changes for LineDiff', () => {
    const base = {
      name: '数据分析师',
      role: '数据分析师' as const,
      description: '旧简介',
      model: 'group/flash',
      effort: undefined,
      uiFormat: 'markdown' as const,
      permissionMode: 'default' as const,
      visibility: 'private' as const,
      enabled: true,
      maxTurns: 10,
      maxBudgetUsd: 1,
      timeoutMs: 60_000,
      tags: ['SQL'],
      serverIds: [],
      skillIds: [],
      subAgentIds: [],
      pluginBindings: [],
      allowedTools: [],
      disallowedTools: [],
      runtimeEnvironmentId: null,
      systemPrompt: '第一版提示词',
    };
    const next = { ...base, description: '新简介', systemPrompt: '第一版提示词\n新增口径校验约束' };
    const stats = diffStats(computeLineDiff(formatAgentDiffSnapshot(base), formatAgentDiffSnapshot(next)));
    expect(stats.added).toBe(2);
    expect(stats.removed).toBe(1);
  });
});

describe('Wren data-domain tabs and SourceEditor language mapping', () => {
  test('exposes 4 tabs and resolves explicit tab or default modeling', () => {
    expect(DATA_DOMAIN_TABS.map((t) => t.id)).toEqual(['modeling', 'sql', 'approvals', 'versions']);
    expect(resolveDataDomainTab({})).toBe('modeling');
    expect(resolveDataDomainTab({ tab: 'sql' })).toBe('sql');
    expect(resolveDataDomainTab({ tab: 'approvals' })).toBe('approvals');
    expect(resolveDataDomainTab({ tab: 'versions' })).toBe('versions');
  });

  test('maps Wren file extensions to CodeMirror languages', () => {
    expect(sourceLanguageForPath('mdl.json')).toBe('json');
    expect(sourceLanguageForPath('knowledge/rules/business.md')).toBe('markdown');
    expect(sourceLanguageForPath('wren_project.yml')).toBe('text');
    expect(sourceLanguageForPath('models/orders.sql')).toBe('text');
  });
});

describe('isImeComposing', () => {
  test('detects native and React IME composition including Safari keyCode 229', () => {
    expect(isImeComposing({ isComposing: true, keyCode: 13 })).toBe(true);
    expect(isImeComposing({ isComposing: false, keyCode: 229 })).toBe(true);
    expect(isImeComposing({ isComposing: false, keyCode: 13 })).toBe(false);
    expect(isImeComposing({ nativeEvent: { isComposing: true, keyCode: 13 } })).toBe(true);
    expect(isImeComposing({ nativeEvent: { isComposing: false, keyCode: 229 } })).toBe(true);
    expect(isImeComposing({ nativeEvent: { isComposing: false, keyCode: 27 } })).toBe(false);
  });
});
