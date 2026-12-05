import {
  AppError,
  CONFIG_STALE_MESSAGE,
  decryptSecrets,
  encryptSecrets,
  fail,
} from '@agentport/core';
import { type CursorPage, type Database, repo } from '@agentport/db';
import {
  type ApiTool,
  maskUrlCredentials,
  type ResourceAccessFilter,
  SECRET_MASK,
  type Server,
  type ServerInput,
} from '@agentport/shared';
import { isoDates, pickIso } from '../../lib/iso.js';

const BASE_KEYS = [
  'id',
  'name',
  'description',
  'createdAt',
  'updatedAt',
  'lastTestedAt',
  'lastTestOk',
  'lastToolCount',
  'lastTestRuntimeEnvironment',
] as const;

export const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const strArray = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
const randomToken = () =>
  crypto.getRandomValues(new Uint8Array(32)).toBase64({ alphabet: 'base64url', omitPadding: true });

export function maskServer(s: Server): Server {
  if (s.kind === 'knowledge' || s.kind === 'data_domain') return s;
  const keys = Object.keys(s.kind === 'stdio' ? s.env : s.headers);
  const masked = Object.fromEntries(keys.map((k) => [k, SECRET_MASK]));
  if (s.kind === 'stdio') return { ...s, env: masked };
  if (s.kind === 'http') return { ...s, url: maskUrlCredentials(s.url), headers: masked };
  return { ...s, baseUrl: maskUrlCredentials(s.baseUrl), headers: masked };
}

export async function toApiServer(row: repo.servers.ServerRow, key: string): Promise<Server> {
  const secrets = row.secretsEncrypted ? await decryptSecrets(row.secretsEncrypted, key) : {};
  const cfg = row.config;
  const base = pickIso(row, BASE_KEYS);
  if (row.kind === 'knowledge')
    return { ...base, kind: 'knowledge', config: { knowledgeBaseId: str(cfg.knowledgeBaseId) } };
  if (row.kind === 'data_domain')
    return { ...base, kind: 'data_domain', config: { dataDomainId: str(cfg.dataDomainId) } };
  if (row.kind === 'stdio')
    return {
      ...base,
      kind: 'stdio',
      command: str(cfg.command),
      args: strArray(cfg.args),
      env: secrets,
    };
  const url = typeof cfg.url === 'string' ? cfg.url : str(cfg.baseUrl);
  return row.kind === 'http'
    ? { ...base, kind: 'http', url, headers: secrets }
    : { ...base, kind: 'generated', baseUrl: url, headers: secrets };
}

export const toApiTool = (row: repo.servers.ApiToolRow): ApiTool =>
  isoDates(row, { method: row.method as ApiTool['method'] });

async function splitInput(input: ServerInput, key: string, mcpToken?: string) {
  const secrets = input.kind === 'stdio' ? input.env : input.headers;
  const secretsEncrypted =
    Object.keys(secrets).length > 0 ? await encryptSecrets(secrets, key) : null;
  const config =
    input.kind === 'stdio'
      ? { command: input.command, args: input.args }
      : input.kind === 'http'
        ? { url: input.url }
        : { baseUrl: input.baseUrl, mcpToken: mcpToken ?? randomToken() };
  return { config, secretsEncrypted };
}

export async function listServerPage(
  db: Database,
  key: string,
  options: {
    access?: ResourceAccessFilter | undefined;
    cursor?: string | undefined;
    limit: number;
  },
): Promise<CursorPage<Server> | null> {
  const page = await repo.servers.listServerPage(db, options);
  if (!page) return null;
  return {
    items: await Promise.all(page.items.map(async (r) => maskServer(await toApiServer(r, key)))),
    nextCursor: page.nextCursor,
  };
}

export async function getServerWithSecrets(
  db: Database,
  id: string,
  key: string,
): Promise<Server | null> {
  const row = await repo.servers.getServer(db, id);
  return row ? toApiServer(row, key) : null;
}

export async function createServer(
  db: Database,
  input: ServerInput,
  key: string,
  ownerBusinessId: string,
): Promise<Server> {
  const split = await splitInput(input, key);
  const row = await repo.servers.createServer(
    db,
    { name: input.name, kind: input.kind, description: input.description, ...split },
    ownerBusinessId,
  );
  return maskServer(await toApiServer(row, key));
}

export async function createServers(
  db: Database,
  inputs: ServerInput[],
  key: string,
  ownerBusinessId: string,
) {
  if (inputs.length === 0) return [];
  const prepared = await Promise.all(
    inputs.map(async (input) => ({
      write: {
        name: input.name,
        kind: input.kind,
        description: input.description,
        ...(await splitInput(input, key)),
      },
      secretKeys: Object.keys(input.kind === 'stdio' ? input.env : input.headers),
    })),
  );
  const byName = new Map(prepared.map((e) => [e.write.name, e]));
  const rows = await repo.servers.createServers(
    db,
    prepared.map((e) => e.write),
    ownerBusinessId,
  );
  return rows.map((row) => {
    const entry = byName.get(row.name);
    return {
      id: row.id,
      name: row.name,
      kind: entry?.write.kind ?? (row.kind as ServerInput['kind']),
      secretKeys: entry?.secretKeys ?? [],
    };
  });
}

export interface ServerPatch {
  kind?: ServerInput['kind'] | undefined;
  name?: string | undefined;
  description?: string | undefined;
  command?: string | undefined;
  args?: string[] | undefined;
  env?: Record<string, string> | undefined;
  url?: string | undefined;
  baseUrl?: string | undefined;
  headers?: Record<string, string> | undefined;
}

export async function updateServer(
  db: Database,
  id: string,
  patch: ServerPatch,
  key: string,
  expectedUpdatedAt?: Date,
): Promise<Server | null> {
  return db.transaction(async (tx) => {
    const row = await repo.servers.lockServer(tx, id);
    if (!row) return null;
    if (expectedUpdatedAt && row.updatedAt.getTime() !== expectedUpdatedAt.getTime())
      throw new AppError('CONFLICT_STALE', CONFIG_STALE_MESSAGE);
    const cur = await toApiServer(row, key);
    if (patch.kind !== undefined && patch.kind !== cur.kind)
      fail('INVALID_INPUT', 'Server 类型创建后不能修改；需要其他类型请新建一个 Server');
    const mergeSec = (next: Record<string, string> | undefined, prev: Record<string, string>) =>
      next
        ? Object.fromEntries(
            Object.entries(next).map(([k, v]) => [k, v === SECRET_MASK ? (prev[k] ?? '') : v]),
          )
        : prev;
    if (cur.kind === 'knowledge' || cur.kind === 'data_domain')
      fail('FORBIDDEN', '平台托管连接由所属设置管理');
    const common = {
      name: patch.name ?? cur.name,
      description: patch.description ?? cur.description,
    };
    const next: ServerInput =
      cur.kind === 'stdio'
        ? {
            ...common,
            kind: 'stdio',
            command: patch.command ?? cur.command,
            args: patch.args ?? cur.args,
            env: mergeSec(patch.env, cur.env),
          }
        : cur.kind === 'http'
          ? {
              ...common,
              kind: 'http',
              url: patch.url ?? cur.url,
              headers: mergeSec(patch.headers, cur.headers),
            }
          : {
              ...common,
              kind: 'generated',
              baseUrl: patch.baseUrl ?? cur.baseUrl,
              headers: mergeSec(patch.headers, cur.headers),
            };
    const split = await splitInput(
      next,
      key,
      typeof row.config.mcpToken === 'string' ? row.config.mcpToken : undefined,
    );
    const secretsUnchanged =
      next.kind === 'stdio'
        ? cur.kind === 'stdio' && Bun.deepEquals(next.env, cur.env, true)
        : (cur.kind === 'http' || cur.kind === 'generated') &&
          Bun.deepEquals(next.headers, cur.headers, true);
    const nextConfig: Record<string, unknown> = { ...row.config, ...split.config };
    if (cur.kind === 'http' && next.kind === 'http' && (next.url !== cur.url || !secretsUnchanged))
      delete nextConfig.toolCatalog;
    const updated = await repo.servers.updateServer(
      tx,
      id,
      {
        name: next.name,
        description: next.description,
        config: nextConfig,
        secretsEncrypted: secretsUnchanged ? row.secretsEncrypted : split.secretsEncrypted,
      },
      expectedUpdatedAt,
    );
    return updated ? maskServer(await toApiServer(updated, key)) : null;
  });
}

export const listTools = async (db: Database, serverId: string): Promise<ApiTool[]> =>
  (await repo.servers.listApiTools(db, serverId)).map(toApiTool);

export async function getMcpToken(db: Database, id: string): Promise<string | null> {
  const token = (await repo.servers.getServer(db, id))?.config.mcpToken;
  return typeof token === 'string' ? token : null;
}

export async function rotateMcpToken(db: Database, id: string): Promise<string | null> {
  return db.transaction(async (tx) => {
    const row = await repo.servers.lockServer(tx, id);
    if (row?.kind !== 'generated') return null;
    const token = randomToken();
    const updated = await repo.servers.updateServer(tx, id, {
      config: { ...row.config, mcpToken: token },
    });
    return updated ? token : null;
  });
}
