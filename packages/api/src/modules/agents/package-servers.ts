import * as C from '@agentport/core';
import { assertSafeUrl, assertServerEndpoint } from '@agentport/core/net-guard';
import type { Database } from '@agentport/db';
import { type apiTools, dataDomains, repo, servers } from '@agentport/db';
import * as S from '@agentport/shared';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';

export type ServerRow = typeof servers.$inferSelect;
export type ToolRow = typeof apiTools.$inferSelect;
export interface PackageResourceAuthorization {
  kind: 'server' | 'skill' | 'plugin' | 'runtime_environment' | 'data_domain' | 'knowledge_base';
  resourceId: string;
  ownerBusinessId: string | null;
}
export type PkgAuth = { authorizeResource?: (r: PackageResourceAuthorization) => Promise<void> };

const ddToken = (n: string) => `DATA_DOMAIN_${n.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_TOKEN`;
const ddSlugOf = (e: ExportedPackageServer) =>
  e.kind === 'data_domain' ? e.dataDomainSlug : e.name.replace(/^dd-/, '');
const ddPackageServerSchema = z.strictObject({
  name: S.slugSchema,
  description: z.string().max(500).default(''),
  secretKeys: z.array(z.string()).max(50).default([]),
  kind: z.literal('data_domain'),
  dataDomainSlug: S.slugSchema,
});
export const packageSidecarSchema = S.agentPackageSidecarSchema.extend({
  servers: z
    .array(z.union([S.agentPackageSidecarSchema.shape.servers.unwrap().element, ddPackageServerSchema]))
    .max(S.AGENT_PACKAGE_LIMITS.servers)
    .default([]),
});
export type PackageSidecar = z.infer<typeof packageSidecarSchema>;
export type ExportedPackageServer = PackageSidecar['servers'][number];
export const isDataDomainPackageServer = (e: ExportedPackageServer) =>
  e.kind === 'data_domain' || (e.kind === 'http' && e.secretKeys.includes(ddToken(e.name)));

const strArgs = (a: unknown) => (Array.isArray(a) ? a.filter((v): v is string => typeof v === 'string') : []);
const strVal = (v: unknown) => (typeof v === 'string' ? v : '');
const selfMcp = (u: string, id: string) => `${u.replace(/\/$/, '')}${S.mcpEndpointPath(id)}`;
const exportUrl = (v: string) => {
  try {
    const u = new URL(v);
    if (u.username || u.password) {
      u.username = '';
      u.password = '';
      return u.toString();
    }
  } catch {}
  return v;
};
const managedEntry = (r: Pick<ServerRow, 'id' | 'name' | 'description' | 'kind'>, selfUrl: string) => {
  const url = selfMcp(selfUrl, r.id);
  const env = r.kind === 'knowledge' ? S.knowledgeTokenEnv(r.name) : ddToken(r.name);
  return {
    server: { name: r.name, description: r.description, kind: 'http' as const, url, secretKeys: [env] },
    mcp: { type: 'http' as const, url, headers: { Authorization: `Bearer \${${env}}` } },
  };
};

export async function authResources(
  auth: PkgAuth | undefined,
  kind: PackageResourceAuthorization['kind'],
  rows: ReadonlyArray<{ id: string; ownerBusinessId: string | null }>,
) {
  if (!auth?.authorizeResource) return;
  for (const r of rows) await auth.authorizeResource({ kind, resourceId: r.id, ownerBusinessId: r.ownerBusinessId });
}

export async function toExportedServer(
  r: ServerRow,
  key: string,
  tools: ToolRow[] | undefined,
  selfUrl: string,
  ddSlug?: string,
): Promise<ExportedPackageServer> {
  if (r.kind === 'data_domain')
    return {
      name: r.name,
      description: r.description,
      secretKeys: [],
      kind: 'data_domain',
      dataDomainSlug: ddSlug ?? r.name.replace(/^dd-/, ''),
    };
  if (r.kind === 'knowledge') return managedEntry(r, selfUrl).server;
  const secretKeys = r.secretsEncrypted ? Object.keys(await C.decryptSecrets(r.secretsEncrypted, key)).sort() : [];
  const base = { name: r.name, description: r.description, secretKeys };
  if (r.kind === 'stdio')
    return { ...base, kind: 'stdio', command: strVal(r.config.command), args: strArgs(r.config.args) };
  const url = exportUrl(strVal(r.kind === 'generated' ? r.config.baseUrl : r.config.url));
  if (r.kind === 'http') return { ...base, kind: 'http', url };
  return {
    ...base,
    kind: 'generated',
    baseUrl: url,
    ...(tools && {
      tools: tools.map(({ id: _i, serverId: _s, createdAt: _c, outputSchema: _o, method, ...t }) => ({
        ...t,
        method: method as S.ApiToolInput['method'],
      })),
    }),
  };
}

export function toPreviewEntry(r: ServerRow, selfUrl: string): S.McpJsonArtifactEntry {
  if (r.kind === 'knowledge' || r.kind === 'data_domain') return managedEntry(r, selfUrl).mcp;
  if (r.kind === 'stdio') return { command: strVal(r.config.command), args: strArgs(r.config.args), env: {} };
  return {
    type: 'http',
    url: r.kind === 'generated' ? selfMcp(selfUrl, r.id) : exportUrl(strVal(r.config.url)),
    headers: {},
  };
}

export async function authExportedServers(db: Database, allServers: readonly ServerRow[], auth?: PkgAuth) {
  const ddSlugBySrv = new Map<string, string>();
  for (const s of allServers) {
    if (s.kind === 'data_domain') {
      const domId = strVal(s.config.dataDomainId);
      const dom = domId ? await repo.platform.getDataDomain(db, domId) : null;
      if (!dom) C.fail('CONFLICT', '该专家绑定的数据域已不存在，无法导出；请重新选择数据域');
      await authResources(auth, 'data_domain', [dom]);
      ddSlugBySrv.set(s.id, dom.slug);
    } else if (s.kind === 'knowledge') {
      const kbId = strVal(s.config.knowledgeBaseId);
      const kb = kbId ? await repo.knowledge.getBase(db, kbId) : null;
      if (!kb) C.fail('CONFLICT', '该专家绑定的知识库已不存在，无法导出；请重新选择知识库');
      await authResources(auth, 'knowledge_base', [kb]);
    } else await authResources(auth, 'server', [s]);
  }
  return ddSlugBySrv;
}

export async function resolveImportedServers(
  db: Database,
  pkgServers: readonly ExportedPackageServer[],
  opts: { nodeEnv: string; selfUrl: string; privateHostAllowlist?: string | undefined },
  auth?: PkgAuth,
) {
  const preAuthorizedServers = new Set<string>();
  const ddEntries = pkgServers.filter(isDataDomainPackageServer);
  const ddResolvedBySrvName = new Map<string, ServerRow>();
  if (ddEntries.length) {
    const [domRows, ddSrvRows] = await Promise.all([
      db
        .select()
        .from(dataDomains)
        .where(inArray(dataDomains.slug, [...new Set(ddEntries.map(ddSlugOf))])),
      db
        .select()
        .from(servers)
        .where(and(inArray(servers.name, [...new Set(ddEntries.map((e) => e.name))]), eq(servers.kind, 'data_domain'))),
    ]);
    const domBySlug = new Map(domRows.map((d) => [d.slug, d]));
    const srvByName = new Map(ddSrvRows.map((s) => [s.name, s]));
    for (const e of ddEntries) {
      const slug = ddSlugOf(e);
      const [dom, srv] = [domBySlug.get(slug), srvByName.get(e.name)];
      if (!dom || !srv || srv.config.dataDomainId !== dom.id)
        C.fail('INVALID_REFERENCE', `目标环境缺少对应数据域：${slug}，请先创建对应数据域后再导入`);
      await authResources(auth, 'data_domain', [dom]);
      preAuthorizedServers.add(srv.id);
      ddResolvedBySrvName.set(e.name, srv);
    }
  }

  const srvEntries = pkgServers.map((e) => {
    const ddSrv = ddResolvedBySrvName.get(e.name);
    if (ddSrv)
      return {
        input: {
          name: e.name,
          description: e.description,
          kind: 'http' as const,
          url: selfMcp(opts.selfUrl, ddSrv.id),
          headers: {},
        },
        tools: undefined,
        secretKeys: [] as string[],
        knowledge: false,
        dataDomain: true,
      };
    if (e.kind === 'data_domain') C.fail('INVALID_REFERENCE', `目标环境缺少对应数据域：${e.dataDomainSlug}`);
    const b = { name: e.name, description: e.description };
    const input: S.ServerInput =
      e.kind === 'stdio'
        ? { ...b, kind: 'stdio', command: e.command, args: e.args, env: {} }
        : e.kind === 'http'
          ? { ...b, kind: 'http', url: e.url, headers: {} }
          : { ...b, kind: 'generated', baseUrl: e.baseUrl, headers: {} };
    return {
      input,
      tools: e.kind === 'generated' ? e.tools : undefined,
      secretKeys: e.secretKeys,
      knowledge: e.kind === 'http' && e.secretKeys.includes(S.knowledgeTokenEnv(e.name)),
      dataDomain: false,
    };
  });

  const knownKb = new Map<string, string>();
  const kbNames = srvEntries.filter((e) => e.knowledge).map((e) => e.input.name);
  if (kbNames.length) {
    const rows = await db
      .select({ id: servers.id, name: servers.name, config: servers.config })
      .from(servers)
      .where(and(inArray(servers.name, kbNames), eq(servers.kind, 'knowledge')));
    for (const r of rows) {
      knownKb.set(r.name, selfMcp(opts.selfUrl, r.id));
      if (typeof r.config.knowledgeBaseId === 'string') {
        const kb = await repo.knowledge.getBase(db, r.config.knowledgeBaseId);
        if (kb) {
          await authResources(auth, 'knowledge_base', [kb]);
          preAuthorizedServers.add(r.id);
        }
      }
    }
  }
  for (const { input, knowledge, dataDomain } of srvEntries) {
    if (input.kind === 'http' && (dataDomain || (knowledge && knownKb.get(input.name) === input.url))) continue;
    if (input.kind === 'http') await assertSafeUrl(input.url, opts.nodeEnv);
    else if (input.kind === 'generated')
      await assertServerEndpoint(input.baseUrl, { nodeEnv: opts.nodeEnv, allowlist: opts.privateHostAllowlist ?? '' });
  }
  return { srvEntries, preAuthorizedServers };
}
