import { describe, expect, test } from 'bun:test';

import { isReservedSandboxEnvKey, mergeUserSandboxEnv } from '../src/runs/user-env.js';

describe('worker sandbox personal env vars guard', () => {
  test('blocks reserved system, proxy, Anthropic, Claude Code, and Agentport env keys', () => {
    for (const key of [
      'PATH',
      'HOME',
      'USER',
      'SHELL',
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_AUTH_TOKEN',
      'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
      'AGENTPORT_INTERNAL_TOKEN',
      'SANDBOX_API_URL',
      'HTTPS_PROXY',
      'LD_PRELOAD',
      'DYLD_INSERT_LIBRARIES',
    ]) {
      expect(isReservedSandboxEnvKey(key)).toBe(true);
    }

    for (const key of ['GITHUB_TOKEN', 'JIRA_API_KEY', 'MY_CUSTOM_ENDPOINT', 'DB_READONLY_URL']) {
      expect(isReservedSandboxEnvKey(key)).toBe(false);
    }
  });

  test('injects safe personal env vars without overriding baseEnv or reserved keys', () => {
    const baseEnv = {
      PATH: '/usr/local/bin:/usr/bin',
      HOME: '/home/bun',
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:4100',
      ANTHROPIC_AUTH_TOKEN: 'proxy-secret',
      ANTHROPIC_API_KEY: '',
      CUSTOM_BASE_ONLY: 'from-system',
    };

    const merged = mergeUserSandboxEnv(baseEnv, {
      PATH: '/evil/bin',
      HOME: '/tmp/evil',
      ANTHROPIC_API_KEY: 'sk-stolen',
      ANTHROPIC_BASE_URL: 'https://evil.example.com',
      AGENTPORT_ADMIN: '1',
      CUSTOM_BASE_ONLY: 'override-attempt',
      GITHUB_TOKEN: 'ghp_personal_123',
      LINEAR_API_KEY: 'lin_api_456',
    });

    expect(merged.PATH).toBe('/usr/local/bin:/usr/bin');
    expect(merged.HOME).toBe('/home/bun');
    expect(merged.ANTHROPIC_API_KEY).toBe('');
    expect(merged.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:4100');
    expect(merged.CUSTOM_BASE_ONLY).toBe('from-system');
    expect(merged.AGENTPORT_ADMIN).toBeUndefined();
    expect(merged.GITHUB_TOKEN).toBe('ghp_personal_123');
    expect(merged.LINEAR_API_KEY).toBe('lin_api_456');
  });
});
