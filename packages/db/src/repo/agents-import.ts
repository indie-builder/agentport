import { fail } from '@agentport/core';
import type * as SH from '@agentport/shared';
import { eq, inArray } from 'drizzle-orm';
import type { AnyPgColumn, AnyPgTable } from 'drizzle-orm/pg-core';

import type { Database, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import {
  type AgentFiles,
  type AgentRow,
  type AgentWrite,
  type HookFields,
  idsOf,
  type JsonObj,
  type RuleFields,
  seedAgent,
  type StyleFields,
  toAgent,
} from './agents-files.js';
import { snapshotAndPublish } from './agents-versions.js';
import * as C from './crud.js';
import type * as Srv from './servers.js';

const { agents: ag, apiTools: at, servers: sv, skills: sk } = S;

const importServerCfg = (i: SH.ServerInput): JsonObj => {
  if (i.kind === 'stdio') return { command: i.command, args: i.args };
  if (i.kind === 'http') return { url: i.url };
  const mcpToken = crypto.getRandomValues(new Uint8Array(32)).toBase64({ alphabet: 'base64url', omitPadding: true });
  return { baseUrl: i.baseUrl, mcpToken };
};
async function uniqueSlug(tx: Transaction, base: string) {
  if (!(await C.existsWhere(tx, ag, eq(ag.slug, base)))) return base;
  const cand = (n: number) => `${base.slice(0, Math.min(60, 64 - `-${n}`.length))}-${n}`;
  let n = 2;
  while (await C.existsWhere(tx, ag, eq(ag.slug, cand(n)))) n += 1;
  return cand(n);
}

type ImportSpec = {
  slug: string;
  values: Omit<AgentWrite, 'slug' | 'createdBy' | 'ownerBusinessId' | 'parentId'>;
  serverNames: string[];
  skillSlugs: string[];
};
type ImportSrv = {
  input: SH.ServerInput;
  tools: Array<SH.ApiToolInput & { enabled: boolean }> | undefined;
  secretKeys: string[];
  knowledge: boolean;
  dataDomain: boolean;
};
type ImportInput = Required<Omit<AgentFiles, 'hooks'>> & {
  businessId: string;
  agent: ImportSpec;
  servers: ImportSrv[];
  skills: Array<Srv.SkillWrite & { files: Array<{ path: string; content: string }> }>;
  hooks: { config: JsonObj | null; files: HookFields[] };
  children: Array<ImportSpec & { rules: RuleFields[]; outputStyles: StyleFields[] }>;
};
type AuthFn = (r: { kind: 'server' | 'skill'; resourceId: string; ownerBusinessId: string | null }) => Promise<void>;

async function importPackageTx(tx: Transaction, input: ImportInput, warnings: string[], auth?: AuthFn) {
  const biz = input.businessId;
  const w = (msg: string) => warnings.push(msg);
  const lbOf = (isKb: boolean) => (isKb ? '知识库' : '数据域');
  const [createdServers, reusedServers, createdSkills]: [string[], string[], string[]] = [[], [], []];
  const byKey = async <T extends AnyPgTable, K extends keyof T['$inferSelect']>(
    t: T,
    col: AnyPgColumn,
    keys: string[],
    k: K,
  ) => {
    const rows = keys.length ? await C.listRows(tx, t, { where: [inArray(col, keys)] }) : [];
    return new Map(rows.map((r) => [String(r[k]), r]));
  };

  const srvNames = input.servers.map((e) => e.input.name);
  const srvByName = await byKey(sv, sv.name, srvNames, 'name');
  for (const { input: sIn, tools, secretKeys, knowledge, dataDomain } of input.servers) {
    const n = sIn.name;
    const ex = srvByName.get(n);
    if (ex) {
      await auth?.({ kind: 'server', resourceId: ex.id, ownerBusinessId: ex.ownerBusinessId });
      reusedServers.push(n);
      if ((ex.kind === 'knowledge' || ex.kind === 'data_domain') && sIn.kind === 'http') {
        const lb = lbOf(ex.kind === 'knowledge');
        w(`「${n}」是${lb}连接，已复用对应的${lb}；凭据由运行时注入，不需要重新填写`);
        continue;
      }
      const badKind = `已存在同名 Server「${n}」，但类型不同（${ex.kind} / ${sIn.kind}），无法复用；请先在包内改名`;
      if (ex.kind !== sIn.kind) fail('INVALID_INPUT', badKind);
      const { mcpToken: _, ...cfg } = importServerCfg(sIn);
      const cfgDiff = Object.entries(cfg).some(([k, v]) => JSON.stringify(ex.config[k]) !== JSON.stringify(v));
      if (cfgDiff) w(`已存在同名 Server「${n}」，其配置与导入包不同，已保留原配置`);
      if (tools?.length) w(`已存在同名 Server「${n}」，其 ${tools.length} 个工具保留原配置，未按导入包覆盖`);
      continue;
    }
    const base = C.pickCols(sIn, 'name', 'kind', 'description');
    const row = await C.insertOne(tx, sv, {
      id: newId('server'),
      ...base,
      config: importServerCfg(sIn),
      secretsEncrypted: null,
      ownerBusinessId: biz,
    });
    if (secretKeys.length) {
      const lb = lbOf(knowledge);
      const msg =
        knowledge || dataDomain
          ? `「${n}」是${lb}连接：请在本实例的专家配置里绑定对应${lb}，导出的地址与凭据不会生效`
          : `「${n}」的密钥需要重新填写：${secretKeys.join(', ')}`;
      w(msg);
    }
    srvByName.set(row.name, row);
    createdServers.push(row.name);
    if (tools?.length) await tx.insert(at).values(tools.map((t) => ({ id: newId('tool'), serverId: row.id, ...t })));
  }

  const skSlugs = input.skills.map((s) => s.slug);
  const skBySlug = await byKey(sk, sk.slug, skSlugs, 'slug');
  const skFiles = await C.groupByCol(tx, S.skillFiles, S.skillFiles.skillId, idsOf([...skBySlug.values()]), 'skillId');
  for (const skIn of input.skills) {
    const ex = skBySlug.get(skIn.slug);
    if (ex) {
      await auth?.({ kind: 'skill', resourceId: ex.id, ownerBusinessId: ex.ownerBusinessId });
      const diff = (cond: boolean, label: string, kept = '原配置') =>
        cond && w(`已存在同名技能「${skIn.slug}」，其${label}与导入包不同，已保留${kept}`);
      diff(ex.name !== skIn.name || ex.description !== skIn.description || ex.body !== skIn.body, '内容');
      const metaDiff =
        (ex.license ?? null) !== (skIn.license ?? null) ||
        (ex.compatibility ?? null) !== (skIn.compatibility ?? null) ||
        !Bun.deepEquals(ex.metadata ?? {}, skIn.metadata ?? {});
      diff(metaDiff, '来源信息');
      const cur = new Map((skFiles.get(ex.id) ?? []).map((f) => [f.path, f.content]));
      const fDiff = cur.size !== skIn.files.length || skIn.files.some((f) => cur.get(f.path) !== f.content);
      diff(fDiff, '资源文件', '原文件');
      continue;
    }
    const { files, ...vals } = skIn;
    const row = await C.insertOne(tx, sk, { id: newId('skill'), ...vals, ownerBusinessId: biz });
    const sfRows = files.map((f) => ({ id: newId('skillFile'), skillId: row.id, ...f }));
    if (sfRows.length) await tx.insert(S.skillFiles).values(sfRows);
    skBySlug.set(row.slug, row);
    createdSkills.push(row.slug);
  }

  const resolve = (names: string[], map: Map<string, { id: string }>) =>
    names.map((n) => map.get(n)?.id).filter((id) => id !== undefined);
  const createOne = async (src: ImportSpec, tag: string, files: AgentFiles, ext: Partial<typeof ag.$inferInsert>) => {
    const slug = await uniqueSlug(tx, src.slug);
    if (slug !== src.slug) w(`${tag}slug "${src.slug}" 已存在，导入为 "${slug}"`);
    const [serverIds, skillIds] = [resolve(src.serverNames, srvByName), resolve(src.skillSlugs, skBySlug)];
    const vals = { id: newId('agent'), slug, createdBy: biz, ownerBusinessId: biz, ...src.values, ...ext };
    return { row: await seedAgent(tx, vals, { serverIds, skillIds }, files), serverIds, skillIds };
  };
  const rootFiles = { ...C.pickCols(input, 'rules', 'styles', 'workflows'), hooks: input.hooks.files };
  const root = await createOne(input.agent, '', rootFiles, { hooksEnabled: false, hooksConfig: input.hooks.config });
  const kids: AgentRow[] = [];
  for (const ch of input.children) {
    const f = { rules: ch.rules, styles: ch.outputStyles };
    kids.push((await createOne(ch, '子智能体 ', f, { parentId: root.row.id })).row);
  }
  const mustPub = async (id: string, validate = false) => {
    const pub = await snapshotAndPublish(tx, id, { validate });
    if (!pub) throw new Error('imported agent disappeared before versioning');
    return pub;
  };
  for (const c of kids) await mustPub(c.id);
  const rootRow = await mustPub(root.row.id, true);
  return {
    agent: toAgent(rootRow, root.serverIds, root.skillIds, idsOf(kids)),
    createdServers,
    reusedServers,
    createdSkills,
    createdSubAgents: kids.map((c) => c.slug),
  };
}

export async function importAgentPackage(db: Database, input: ImportInput, authorizeResource?: AuthFn) {
  const warnings: string[] = [];
  const created = await C.rethrowUnique(
    () => db.transaction((tx) => importPackageTx(tx, input, warnings, authorizeResource)),
    () => fail('CONFLICT', '导入期间同名 Server、技能或智能体被其他请求占用，请重试'),
  );
  return { ...created, warnings };
}
