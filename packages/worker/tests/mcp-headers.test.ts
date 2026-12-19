import { describe, expect, test } from 'bun:test';

import { encryptSecrets } from '@agentport/core';

import {
  applyMcpHeaderInterpolation,
  interpolateMcpHeaders,
  loadConversationSessionSecrets,
  resolveEffectiveRunOptions,
  type WorkspaceMcpServerItem,
} from '../src/runs/mcp-headers.js';
import { shouldInjectPersonalContext } from '../src/runs/user-env.js';

const SECRET_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64url');
const noopLogger = { warn: () => undefined };

describe('IM & personal context isolation', () => {
  test('excludes IM bot runs and embed channel runs from personal env/memory/session-secret injection', () => {
    expect(shouldInjectPersonalContext({ trigger: 'chat', channelId: null, metadata: {} }, { kind: 'user' })).toBe(
      true,
    );
    expect(
      shouldInjectPersonalContext(
        { trigger: 'chat', channelId: null, metadata: { imChannelId: 'imc_1' } },
        { kind: 'user' },
      ),
    ).toBe(false);
    expect(
      shouldInjectPersonalContext(
        { trigger: 'event', channelId: null, metadata: { imChannelId: 'imc_1' } },
        { kind: 'user' },
      ),
    ).toBe(false);
    expect(
      shouldInjectPersonalContext(
        { trigger: 'chat', channelId: null, metadata: { embedChannelId: 'emb_1' } },
        { kind: 'user' },
      ),
    ).toBe(false);
    expect(shouldInjectPersonalContext({ trigger: 'chat', channelId: 'chn_1', metadata: {} }, { kind: 'user' })).toBe(
      false,
    );
    expect(shouldInjectPersonalContext({ trigger: 'chat', channelId: null, metadata: {} }, { kind: 'service' })).toBe(
      false,
    );
  });
});

describe('MCP header dynamic secret interpolation', () => {
  test('expands USER_ENV and SESSION_SECRET with fallback, precedence, and reserved-key guard', () => {
    const out = interpolateMcpHeaders(
      {
        Authorization: 'Bearer ${SESSION_SECRET:API_TOKEN}',
        'X-Fallback': '${SESSION_SECRET:ORG_KEY}',
        'X-User-Env': 'tenant=${USER_ENV:TENANT_ID};env=${USER_ENV:STAGE}',
        'X-Missing': '${USER_ENV:NO_SUCH_VAR}',
        'X-Reserved': '${USER_ENV:ANTHROPIC_API_KEY}|${SESSION_SECRET:PATH}',
      },
      {
        userEnv: {
          API_TOKEN: 'user_token_old',
          ORG_KEY: 'org_from_user_env',
          TENANT_ID: 't_42',
          STAGE: 'prod',
          ANTHROPIC_API_KEY: 'should_never_expand',
        },
        sessionSecrets: {
          API_TOKEN: 'session_token_override',
          PATH: '/evil/path',
        },
      },
    );

    expect(out.Authorization).toBe('Bearer session_token_override');
    expect(out['X-Fallback']).toBe('org_from_user_env');
    expect(out['X-User-Env']).toBe('tenant=t_42;env=prod');
    expect(out['X-Missing']).toBe('${USER_ENV:NO_SUCH_VAR}');
    expect(out['X-Reserved']).toBe('${USER_ENV:ANTHROPIC_API_KEY}|${SESSION_SECRET:PATH}');
  });

  test('applyMcpHeaderInterpolation only mutates external http servers, never internal or stdio servers', () => {
    const servers: WorkspaceMcpServerItem[] = [
      {
        id: 'srv_ext',
        name: 'jira',
        kind: 'http',
        entry: {
          type: 'http',
          url: 'https://mcp.jira.example.com',
          headers: { Authorization: 'Bearer ${SESSION_SECRET:JIRA_TOKEN}' },
        },
      },
      {
        id: 'srv_kb',
        name: 'knowledge',
        kind: 'knowledge',
        entry: {
          type: 'http',
          url: 'http://api/mcp/knowledge',
          headers: { Authorization: 'Bearer ${SESSION_SECRET:JIRA_TOKEN}' },
        },
      },
      {
        id: 'srv_stdio',
        name: 'local_cli',
        kind: 'stdio',
        entry: {
          type: 'stdio',
          command: 'node',
          args: ['server.js'],
          env: { TOKEN: '${USER_ENV:JIRA_TOKEN}' },
        },
      },
    ];

    const res = applyMcpHeaderInterpolation(servers, {
      userEnv: {},
      sessionSecrets: { JIRA_TOKEN: 'jira_live_abc' },
    });
    expect(res.changed).toBe(true);
    expect(res.servers[0]?.entry.type === 'http' && res.servers[0].entry.headers.Authorization).toBe(
      'Bearer jira_live_abc',
    );
    // Internal knowledge server untouched
    expect(res.servers[1]?.entry.type === 'http' && res.servers[1].entry.headers.Authorization).toBe(
      'Bearer ${SESSION_SECRET:JIRA_TOKEN}',
    );
    // Stdio server untouched
    expect(res.servers[2]?.entry.type === 'stdio' && res.servers[2].entry.env.TOKEN).toBe('${USER_ENV:JIRA_TOKEN}');
  });

  test('loadConversationSessionSecrets decrypts encrypted Redis payload and skips reserved keys', async () => {
    const encOk = await encryptSecrets({ value: 'secret_abc' }, SECRET_KEY);
    const encRes = await encryptSecrets({ value: 'blocked' }, SECRET_KEY);
    const payload = JSON.stringify({
      version: 1,
      entries: {
        GITHUB_TOKEN: { encryptedValue: encOk, updatedAt: '2026-12-19T00:00:00.000Z' },
        ANTHROPIC_API_KEY: { encryptedValue: encRes, updatedAt: '2026-12-19T00:00:00.000Z' },
      },
    });
    let capturedKey = '';
    const secrets = await loadConversationSessionSecrets(
      'redis://unused',
      'cnv_99',
      SECRET_KEY,
      noopLogger,
      async (k) => {
        capturedKey = k;
        return payload;
      },
    );
    expect(capturedKey).toBe('chat:session_secrets:cnv_99');
    expect(secrets).toEqual({ GITHUB_TOKEN: 'secret_abc' });
  });
});

describe('Chat runtime modelOverride, effortOverride, and defaultChatModel fallback', () => {
  test('prefers modelOverride > agentModel > defaultChatModel and effortOverride > agentEffort', () => {
    expect(
      resolveEffectiveRunOptions({
        agentModel: 'claude-sonnet-4-5',
        agentEffort: 'low',
        metadata: { modelOverride: 'claude-opus-4-1', effortOverride: 'high' },
        defaultChatModel: 'claude-haiku-3-5',
      }),
    ).toEqual({ model: 'claude-opus-4-1', effort: 'high' });

    expect(
      resolveEffectiveRunOptions({
        agentModel: '',
        agentEffort: 'medium',
        metadata: {},
        defaultChatModel: 'claude-sonnet-4-5',
      }),
    ).toEqual({ model: 'claude-sonnet-4-5', effort: 'medium' });

    expect(
      resolveEffectiveRunOptions({
        agentModel: 'claude-sonnet-4-5',
        agentEffort: null,
        metadata: { effortOverride: 'invalid_value' },
        defaultChatModel: null,
      }),
    ).toEqual({ model: 'claude-sonnet-4-5' });
  });
});
