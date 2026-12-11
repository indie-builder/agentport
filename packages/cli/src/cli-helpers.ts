import type { ParseArgsConfig } from 'node:util';

import { AgentportClient } from '@agentport/sdk';

import { readCliConfig, resolveAuth, resolveConfigPath } from './config.js';

export type OptionDefs = NonNullable<ParseArgsConfig['options']>;
export type ParsedValues = Record<string, string | boolean | (string | boolean)[] | undefined>;

interface CommandContext {
  values: ParsedValues;
  positionals: string[];
  json: boolean;
}

export interface CommandSpec {
  path: readonly string[];
  usage: string;
  summary: string;
  options: OptionDefs;
  run: (ctx: CommandContext) => Promise<number>;
}

export const GLOBAL_OPTIONS: OptionDefs = {
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
  json: { type: 'boolean' },
  url: { type: 'string' },
  token: { type: 'string' },
  profile: { type: 'string' },
};

export function stringOpt(values: ParsedValues, key: string): string | undefined {
  const val = values[key];
  return typeof val === 'string' ? val : undefined;
}

export function boolOpt(values: ParsedValues, key: string): boolean {
  return values[key] === true;
}

export function stringArrayOpt(values: ParsedValues, key: string): string[] {
  const val = values[key];
  if (typeof val === 'string') return [val];
  if (Array.isArray(val)) return val.filter((v): v is string => typeof v === 'string');
  return [];
}

export function parsePositiveIntOpt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} 必须是正整数`);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`${name} 必须是正整数`);
  return parsed;
}

export function parseNonNegIntOpt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} 必须是非负整数`);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`${name} 必须是非负整数`);
  return parsed;
}

export async function createClientFromContext(values: ParsedValues): Promise<AgentportClient> {
  const configPath = resolveConfigPath();
  const config = await readCliConfig(configPath);
  const auth = resolveAuth({
    url: stringOpt(values, 'url'),
    token: stringOpt(values, 'token'),
    profile: stringOpt(values, 'profile'),
    config,
    configPath,
  });
  return new AgentportClient({ baseUrl: auth.url, apiKey: auth.token });
}

export function createSignalController(): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const onSigint = () => controller.abort();
  const onSigterm = () => controller.abort();
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  return {
    signal: controller.signal,
    dispose: () => {
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
    },
  };
}
