import * as core from '@agentport/core';
import { type CursorPage, type Database, repo } from '@agentport/db';
import * as sp from '@agentport/shared';

type Iso<T> = {
  [K in keyof T]: T[K] extends Date ? string : T[K] extends Date | null ? string | null : T[K];
};
const isoDates = <T extends object>(row: T): Iso<T> =>
  Object.fromEntries(
    Object.entries(row).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v]),
  ) as Iso<T>;

export const str = (v: unknown) => (typeof v === 'string' ? v : '');
const strArr = (v: unknown) =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
const randomToken = () =>
  crypto.getRandomValues(new Uint8Array(32)).toBase64({ alphabet: 'base64url', omitPadding: true });

export function maskServer(s: sp.Server): sp.Server {
  if (s.kind === 'knowledge' || s.kind === 'data_domain') return s;
  const src = s.kind === 'stdio' ? s.env : s.headers;
  const masked = Object.fromEntries(Object.keys(src).map((k) => [k, sp.SECRET_MASK]));
  if (s.kind === 'stdio') return { ...s, env: masked };
  if (s.kind === 'http') return { ...s, url: sp.maskUrlCredentials(s.url), headers: masked };
  return { ...s, baseUrl: sp.maskUrlCredentials(s.baseUrl), headers: masked };
}

export async function toApiServer(row: repo.servers.ServerRow, key: string): Promise<sp.Server> {
  const secrets = row.secretsEncrypted ? await core.decryptSecrets(row.secretsEncrypted, key) : {};
  const { config, secretsEncrypted: _s, ownerBusinessId: _o, kind: _k, ...rest } = row;
  const base = isoDates(rest);
  if (row.kind === 'knowledge')
    return { ...base, kind: 'knowledge', config: { knowledgeBaseId: str(config.knowledgeBaseId) } };
  if (row.kind === 'data_domain')
    return { ...base, kind: 'data_domain', config: { dataDomainId: str(config.dataDomainId) } };
  if (row.kind === 'stdio')
    return {
      ...base,
      kind: 'stdio',
      command: str(config.command),
      args: strArr(config.args),
      env: secrets,
    };
  const url = typeof config.url === 'string' ? config.url : str(config.baseUrl);
  return row.kind === 'http'
    ? { ...base, kind: 'http', url, headers: secrets }
    : { ...base, kind: 'generated', baseUrl: url, headers: secrets };
}

async function splitInput(input: sp.ServerInput, key: string, mcpToken?: string) {
  const secretMap = input.kind === 'stdio' ? input.env : input.headers;
  const config =
    input.kind === 'stdio'
      ? { command: input.command, args: input.args }
      : input.kind === 'http'
        ? { url: input.url }
        : { baseUrl: input.baseUrl, mcpToken: mcpToken ?? randomToken() };
  return {
    config,
    secretsEncrypted:
      Object.keys(secretMap).length > 0 ? await core.encryptSecrets(secretMap, key) : null,
  };
}

export async function listServerPage(
  db: Database,
  key: string,
  options: { access?: sp.ResourceAccessFilter; cursor?: string; limit: number },
): Promise<CursorPage<sp.Server> | null> {
  const page = await repo.servers.listServerPage(db, options);
  if (!page) return null;
  const items = await Promise.all(
    page.items.map(async (r) => maskServer(await toApiServer(r, key))),
  );
  return { items, nextCursor: page.nextCursor };
}

export async function createServer(
  db: Database,
  input: sp.ServerInput,
  key: string,
  owner: string,
) {
  const write = {
    name: input.name,
    kind: input.kind,
    description: input.description,
    ...(await splitInput(input, key)),
  };
  return maskServer(await toApiServer(await repo.servers.createServer(db, write, owner), key));
}

export async function createServers(
  db: Database,
  inputs: sp.ServerInput[],
  key: string,
  owner: string,
) {
  if (!inputs.length) return [];
  const prep = await Promise.all(
    inputs.map(async (i) => ({
      write: {
        name: i.name,
        kind: i.kind,
        description: i.description,
        ...(await splitInput(i, key)),
      },
      secretKeys: Object.keys(i.kind === 'stdio' ? i.env : i.headers),
    })),
  );
  const byName = new Map(prep.map((e) => [e.write.name, e]));
  const rows = await repo.servers.createServers(
    db,
    prep.map((e) => e.write),
    owner,
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    kind: byName.get(r.name)?.write.kind ?? (r.kind as sp.ServerInput['kind']),
    secretKeys: byName.get(r.name)?.secretKeys ?? [],
  }));
}

const mergeSecrets = (next: Record<string, string> | undefined, prev: Record<string, string>) =>
  next
    ? Object.fromEntries(
        Object.entries(next).map(([k, v]) => [k, v === sp.SECRET_MASK ? (prev[k] ?? '') : v]),
      )
    : prev;

export async function updateServer(
  db: Database,
  id: string,
  patch: {
    kind?: sp.ServerInput['kind'] | undefined;
    name?: string | undefined;
    description?: string | undefined;
    command?: string | undefined;
    args?: string[] | undefined;
    env?: Record<string, string> | undefined;
    url?: string | undefined;
    baseUrl?: string | undefined;
    headers?: Record<string, string> | undefined;
  },
  key: string,
  expectedUpdatedAt?: Date,
): Promise<sp.Server | null> {
  return db.transaction(async (tx) => {
    const row = await repo.servers.lockServer(tx, id);
    if (!row) return null;
    if (expectedUpdatedAt && row.updatedAt.getTime() !== expectedUpdatedAt.getTime())
      core.fail('CONFLICT_STALE', core.CONFIG_STALE_MESSAGE);
    const cur = await toApiServer(row, key);
    if (patch.kind !== undefined && patch.kind !== cur.kind)
      core.fail('INVALID_INPUT', 'Server 类型创建后不能修改；需要其他类型请新建一个 Server');
    if (cur.kind === 'knowledge' || cur.kind === 'data_domain')
      core.fail('FORBIDDEN', '平台托管连接由所属设置管理');
    const name = patch.name ?? cur.name;
    const description = patch.description ?? cur.description;
    const next: sp.ServerInput =
      cur.kind === 'stdio'
        ? {
            name,
            description,
            kind: 'stdio',
            command: patch.command ?? cur.command,
            args: patch.args ?? cur.args,
            env: mergeSecrets(patch.env, cur.env),
          }
        : cur.kind === 'http'
          ? {
              name,
              description,
              kind: 'http',
              url: patch.url ?? cur.url,
              headers: mergeSecrets(patch.headers, cur.headers),
            }
          : {
              name,
              description,
              kind: 'generated',
              baseUrl: patch.baseUrl ?? cur.baseUrl,
              headers: mergeSecrets(patch.headers, cur.headers),
            };
    const token = typeof row.config.mcpToken === 'string' ? row.config.mcpToken : undefined;
    const split = await splitInput(next, key, token);
    const secretsUnchanged =
      next.kind === 'stdio'
        ? cur.kind === 'stdio' && Bun.deepEquals(next.env, cur.env, true)
        : (cur.kind === 'http' || cur.kind === 'generated') &&
          Bun.deepEquals(next.headers, cur.headers, true);
    const nextConfig: Record<string, unknown> = { ...row.config, ...split.config };
    if (cur.kind === 'http' && next.kind === 'http' && (next.url !== cur.url || !secretsUnchanged))
      delete nextConfig.toolCatalog;
    const write = {
      name: next.name,
      description: next.description,
      config: nextConfig,
      secretsEncrypted: secretsUnchanged ? row.secretsEncrypted : split.secretsEncrypted,
    };
    const updated = await repo.servers.updateServer(tx, id, write, expectedUpdatedAt);
    return updated ? maskServer(await toApiServer(updated, key)) : null;
  });
}

const toApiTool = (row: repo.servers.ApiToolRow): sp.ApiTool => {
  const { method, ...rest } = isoDates(row);
  return { ...rest, method: method as sp.ApiTool['method'] };
};

export const listTools = async (db: Database, serverId: string) =>
  (await repo.servers.listApiTools(db, serverId)).map(toApiTool);
export const createTool = async (db: Database, serverId: string, input: sp.ApiToolInput) =>
  toApiTool(
    await repo.servers.createApiTool(db, {
      serverId,
      ...input,
      outputSchema: input.outputSchema ?? null,
    }),
  );
export const createTools = async (db: Database, serverId: string, inputs: sp.ApiToolInput[]) =>
  (await repo.servers.createApiTools(db, serverId, inputs)).map(toApiTool);
export async function updateTool(
  db: Database,
  serverId: string,
  toolId: string,
  patch: repo.servers.ApiToolPatch,
) {
  const row = await repo.servers.updateApiTool(db, serverId, toolId, patch);
  return row ? toApiTool(row) : null;
}
export async function getMcpToken(db: Database, id: string) {
  const token = (await repo.servers.getServer(db, id))?.config.mcpToken;
  return typeof token === 'string' ? token : null;
}
export async function rotateMcpToken(db: Database, id: string) {
  return db.transaction(async (tx) => {
    const row = await repo.servers.lockServer(tx, id);
    if (row?.kind !== 'generated') return null;
    const token = randomToken();
    const ok = await repo.servers.updateServer(tx, id, {
      config: { ...row.config, mcpToken: token },
    });
    return ok ? token : null;
  });
}
