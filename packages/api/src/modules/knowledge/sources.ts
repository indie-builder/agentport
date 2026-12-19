import { AppError, decryptSecrets, encryptSecrets } from '@agentport/core';
import { repo, schema } from '@agentport/db';
import {
  type KnowledgeSourceInput,
  knowledgeSourceInputSchema,
  knowledgeSourceRangeExternalIdMax,
} from '@agentport/shared';
import { and, eq } from 'drizzle-orm';

import type { RequestContext as Ctx } from '../../http/context.js';
import { rethrowConflict } from '../../http/errors.js';
import { pageOptions, requireCursorPage } from '../../http/pagination.js';
import { INVALID_CRON_MESSAGE, isSchedulableCron } from '../../lib/cron.js';
import * as M from './common.js';
import { browseSourceResources } from './source-browse.js';

type SourceRow = typeof schema.knowledgeSources.$inferSelect;
type RangeRow = typeof schema.knowledgeSourceRanges.$inferSelect;
type SrcType = SourceRow['type'];
type IdRule = [ok: (id: string) => boolean, tail: string];

const [K, H] = [repo.knowledge, M.os];
const SENSITIVE_KEY = /(token|secret|password|apikey|credential)/i;
const SAFE_TOKEN = /^[A-Za-z0-9._-]+$/;
const UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
const POSITIVE_ID = /^[1-9][0-9]*$/;
const GITHUB_OWNER = /^[A-Za-z0-9-]+$/;
const GITHUB_REPO = /^[A-Za-z0-9._-]+$/;
const BASE_URL_INVALID = 'config.baseUrl 不是合法 URL';

const safeRel = (v: string) =>
  v.length > 0 &&
  !v.startsWith('/') &&
  !v.endsWith('/') &&
  !/[\\\0?#]/.test(v) &&
  !/%(25)*(2f|5c|00)/i.test(v) &&
  v.split('/').every((p) => p !== '' && p !== '.' && p !== '..');

const sp = (s?: string) => (s ? s.split(' ') : undefined);
const sr = (
  cfg?: string,
  sec?: string,
  url?: 'opt' | 'req' | 'site',
  kinds?: string,
  identity?: string,
  id?: IdRule,
) => ({
  cfg: sp(cfg),
  sec: sp(sec),
  url,
  kinds: sp(kinds),
  identity: sp(identity),
  id,
});
const FEISHU = sr('appId', 'appSecret', 'opt');
const LARK_ID: IdRule = [(i) => SAFE_TOKEN.test(i), '不是合法的 Lark token'];
const RULES: Partial<Record<SrcType, ReturnType<typeof sr>>> = {
  feishu_wiki: FEISHU,
  feishu_drive: FEISHU,
  gitlab: sr('projectId ref', 'token', 'req'),
  github: sr('projectId', 'token', 'opt'),
  lark_wiki: sr('appId', 'appSecret', undefined, 'wiki_space wiki_node', 'appId', LARK_ID),
  lark_drive: sr('appId', 'appSecret', undefined, 'drive_folder', 'appId', LARK_ID),
  notion: sr('', 'apiKey', undefined, 'notion_page notion_database notion_data_source', '', [
    (i) => UUID.test(i),
    '不是合法的 Notion UUID',
  ]),
  confluence: sr('', '', 'site', 'confluence_space confluence_page', 'authMode baseUrl email cloudId', [
    (i) => POSITIVE_ID.test(i),
    '必须是 Confluence 数字 ID',
  ]),
  yuque: sr('', 'apiToken', undefined, 'yuque_repo', '', [
    (i) => POSITIVE_ID.test(i) && Number.isSafeInteger(Number(i)),
    '必须是正整数知识库 ID',
  ]),
  dingtalk: sr(
    'clientId operatorUnionId',
    'clientSecret',
    undefined,
    'dingtalk_workspace dingtalk_node',
    'clientId operatorUnionId',
  ),
  ima: sr('clientId', 'apiKey', undefined, 'ima_kb', 'clientId'),
  seafile: sr('', 'apiToken', 'site', 'seafile_repo', 'baseUrl', [(i) => UUID.test(i), '必须是 Seafile 库 UUID']),
  nextcloud: sr('username', 'appPassword', 'site', 'nextcloud_path', 'baseUrl username', [
    (p) => p === '/' || (p.startsWith('/') && safeRel(p.slice(1))),
    '必须是账号根目录下的绝对路径',
  ]),
  wecom_drive: sr('corpId', 'corpSecret', 'opt', 'wecom_drive_space wecom_drive_folder', 'corpId', [
    (i) => SAFE_TOKEN.test(i),
    '不是合法的企业微信微盘空间或目录 ID',
  ]),
};

const toSource = ({ secretsEncrypted, config, ...r }: SourceRow, ranges: RangeRow[]) => ({
  ...r,
  config: Object.fromEntries(Object.entries(config).filter(([k]) => !SENSITIVE_KEY.test(k))),
  hasSecret: secretsEncrypted !== null,
  ranges,
});

function siteUrlIssue(v: unknown): string | null {
  const raw = typeof v === 'string' ? v.trim() : '';
  if (!raw) return '缺少 config.baseUrl';
  const u = URL.parse(raw);
  if (!u) return BASE_URL_INVALID;
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'config.baseUrl 只支持 http/https';
  if (u.username || u.password) return 'config.baseUrl 不能包含账号密码';
  return u.search || u.hash ? 'config.baseUrl 不能包含查询串或片段' : null;
}

function configIssues(
  type: SrcType,
  config: Record<string, unknown>,
  secrets: Record<string, string> | null,
  ranges: Array<{ kind: string; externalId: string; ref: string | null; paths: string[]; enabled: boolean }>,
): string[] {
  const issues: string[] = [];
  const text = (k: string) => (typeof config[k] === 'string' ? config[k].trim() : '');
  if (!ranges.length) issues.push('来源至少需要一个范围');
  else if (!ranges.some((r) => r.enabled)) issues.push('至少需要一个启用的范围');

  const rule = RULES[type];
  if (rule?.kinds) {
    const maxId = (knowledgeSourceRangeExternalIdMax as Partial<Record<SrcType, number>>)[type];
    for (const r of ranges) {
      if (maxId !== undefined && r.externalId.length > maxId)
        issues.push(`范围 ${r.externalId.slice(0, 40)} 的 ID 超过 ${maxId} 字符`);
      if (r.ref !== null) issues.push(`范围 ${r.externalId} 不应填写 ref`);
      if (type === 'seafile') {
        if (new Set(r.paths).size !== r.paths.length) issues.push(`范围 ${r.externalId} 的目录不能重复`);
        for (const p of r.paths) if (!safeRel(p)) issues.push(`范围 ${r.externalId} 的目录 ${p} 必须是库内相对路径`);
      } else if (r.paths.length) issues.push(`范围 ${r.externalId} 不支持 paths`);
      if (r.enabled && !rule.kinds.includes(r.kind))
        issues.push(`范围 ${r.externalId} 的类型必须属于 ${rule.kinds.join('、')}（当前 ${r.kind}）`);
    }
  }

  const enabled = ranges.filter((r) => r.enabled);
  if (rule?.url === 'site') {
    const u = siteUrlIssue(config.baseUrl);
    if (u) issues.push(u);
  } else if (rule?.url === 'req' && !URL.canParse(text('baseUrl'))) issues.push(BASE_URL_INVALID);
  else if (rule?.url === 'opt' && text('baseUrl') && !URL.canParse(text('baseUrl'))) issues.push(BASE_URL_INVALID);
  for (const k of rule?.cfg ?? []) if (!text(k)) issues.push(`缺少 config.${k}`);
  for (const k of rule?.sec ?? []) if (!secrets?.[k]) issues.push(`缺少凭证 ${k}`);
  if (rule?.id) {
    const [ok, tail] = rule.id;
    for (const r of enabled) if (!ok(r.externalId)) issues.push(`范围 ${r.externalId} ${tail}`);
  }
  if (type === 'github') {
    for (const r of enabled) {
      if (r.kind !== 'github_repo') {
        issues.push(`范围 ${r.externalId} 的类型必须是仓库（github_repo）`);
        continue;
      }
      const [o, n, ...rest] = r.externalId.split('/');
      if (rest.length || !o || !n || !GITHUB_OWNER.test(o) || !GITHUB_REPO.test(n) || n === '.' || n === '..')
        issues.push(`范围 ${r.externalId} 需为 owner/repo（owner 仅字母、数字、连字符，repo 不能是 . 或 ..）`);
    }
  } else if (type === 'confluence') {
    const mode = text('authMode');
    if (mode !== 'cloud_basic' && mode !== 'cloud_scoped' && mode !== 'dc_pat')
      issues.push('config.authMode 必须是 cloud_basic、cloud_scoped 或 dc_pat');
    else if (mode === 'dc_pat') {
      if (!secrets?.pat) issues.push('缺少凭证 pat');
      if (secrets?.apiToken) issues.push('凭证 apiToken 仅用于 Cloud 模式');
    } else {
      if (!text('email')) issues.push('缺少 config.email');
      if (!secrets?.apiToken) issues.push('缺少凭证 apiToken');
      if (secrets?.pat) issues.push('凭证 pat 仅用于 dc_pat 模式');
      if (mode === 'cloud_scoped' && !text('cloudId')) issues.push('缺少 config.cloudId');
    }
  }
  return issues;
}

const encryptIfAny = async (c: Ctx, s: Record<string, string> | undefined) =>
  s === undefined ? undefined : Object.keys(s).length ? encryptSecrets(s, c.config.APP_SECRET_KEY) : null;
const assertCron = (cron: string | null | undefined) => {
  if (cron != null && !isSchedulableCron(cron, 'UTC'))
    throw new AppError('INVALID_INPUT', INVALID_CRON_MESSAGE, { path: '/syncCron' });
};

export const baseSourceHandlers = {
  sources: H.bases.sources.handler(async ({ input: { params, query }, context: c }) => {
    await M.authBase(c, params.id);
    const page = requireCursorPage(await K.listSources(c.db, params.id, pageOptions(query)));
    const bySource = await K.listRangesBySourceIds(
      c.db,
      page.items.map((r) => r.id),
    );
    return { items: page.items.map((r) => toSource(r, bySource.get(r.id) ?? [])), nextCursor: page.nextCursor };
  }),
  createSource: H.bases.createSource.handler(async ({ input: { params, body: b }, context: c }) => {
    const base = await M.authBase(c, params.id, 'knowledge.sources.manage');
    assertCron(b.syncCron);
    const issues = configIssues(b.type, b.config, b.secrets, b.ranges);
    if (issues.length) M.bad(issues.join('；'));
    const { source, ranges } = await K.createSource(
      c.db,
      {
        ...b,
        baseId: base.id,
        secretsEncrypted: (await encryptIfAny(c, b.secrets)) ?? null,
      },
      M.auditEntry(c, 'knowledge.source.created', undefined, { baseId: base.id, type: b.type, name: b.name }),
    );
    return toSource(source, ranges);
  }),
};

export const sourceHandlers = {
  browseResources: H.sources.browseResources.handler(({ input: { params, body }, context: c }) =>
    browseSourceResources(c, params.baseId, body),
  ),
  update: H.sources.update.handler(async ({ input: { params, body: b }, context: c }) => {
    const source = await M.authSource(c, params.sourceId, 'knowledge.sources.manage');
    const ranges = await K.listRanges(c.db, source.id);
    assertCron(b.syncCron);
    if (b.config !== undefined) {
      const norm = (v: unknown) => (typeof v === 'string' ? v.trim() : (v ?? null));
      const idIssues = (RULES[source.type]?.identity ?? [])
        .filter((f) => norm(source.config[f]) !== norm(b.config?.[f]))
        .map((f) => `连接身份字段 config.${f} 创建后不可修改，请新建来源`);
      if (idIssues.length) M.bad(idIssues.join('；'));
    }
    let parsed: KnowledgeSourceInput | null = null;
    if (b.config !== undefined || b.secrets !== undefined || b.ranges !== undefined) {
      const stored =
        source.secretsEncrypted && b.secrets === undefined
          ? await decryptSecrets(source.secretsEncrypted, c.config.APP_SECRET_KEY)
          : null;
      const res = knowledgeSourceInputSchema.safeParse({
        type: source.type,
        name: b.name ?? source.name,
        syncCron: b.syncCron === undefined ? source.syncCron : b.syncCron,
        config: b.config ?? source.config,
        secrets: b.secrets ?? stored ?? {},
        ranges: b.ranges ?? ranges,
      });
      if (!res.success) {
        const i = res.error.issues[0];
        const path = i?.path.join('.');
        throw new AppError('INVALID_INPUT', i?.message ?? '配置不合法', path ? { path } : undefined);
      }
      parsed = res.data;
      const issues = configIssues(source.type, parsed.config, parsed.secrets, parsed.ranges);
      if (issues.length) M.bad(issues.join('；'));
    }
    const secretsEncrypted = await encryptIfAny(
      c,
      parsed && b.secrets !== undefined ? (parsed.secrets as Record<string, string>) : undefined,
    );
    const patch = M.defined({
      name: b.name,
      config: parsed && b.config !== undefined ? parsed.config : undefined,
      secretsEncrypted,
      status: b.status,
      syncCron: b.syncCron,
      ranges: parsed && b.ranges !== undefined ? parsed.ranges : undefined,
    });
    const audit = M.auditEntry(c, 'knowledge.source.updated', source.id, {
      baseId: source.baseId,
      fields: Object.keys(patch),
    });
    const result = await K.replaceSourceScope(c.db, source.id, patch, audit).catch((e) =>
      rethrowConflict(e, '存在重复的来源范围'),
    );
    return { ...toSource(result.source, result.ranges), disabledDocumentIds: result.disabledDocumentIds };
  }),
  remove: H.sources.remove.handler(async ({ input: { params, query }, context: c }) => {
    const source = await M.authSource(c, params.sourceId, 'knowledge.sources.manage');
    const audit = M.auditEntry(c, 'knowledge.source.deleted', source.id, {
      baseId: source.baseId,
      documents: query.documents,
    });
    return (await K.deleteSource(c.db, params.sourceId, query.documents, audit)) ?? M.notFound('来源');
  }),
  test: H.sources.test.handler(async ({ input: { params }, context: c }) => {
    const source = await M.authSource(c, params.sourceId, 'knowledge.sources.manage');
    const ranges = await K.listRanges(c.db, source.id);
    const issues: string[] = [];
    let secrets: Record<string, string> | null = null;
    if (source.secretsEncrypted) {
      try {
        secrets = await decryptSecrets(source.secretsEncrypted, c.config.APP_SECRET_KEY);
      } catch {
        issues.push('已保存的凭证无法解密，请重新填写');
      }
    }
    issues.push(...configIssues(source.type, source.config, secrets, ranges));
    if (issues.length) M.bad(issues.join('；'));
    return {
      jobId: (await M.enqueue(c, { type: 'source_probe', sourceId: source.id }, source.baseId, null, source.id)).id,
    };
  }),
  sync: H.sources.sync.handler(async ({ input: { params }, context: c }) => {
    const source = await M.authSource(c, params.sourceId, 'knowledge.execute');
    const audit = M.auditEntry(c, 'knowledge.source.synced', source.id, { baseId: source.baseId });
    const { job, run } = await M.enqueueSourceSync(c, params.sourceId, audit);
    return { jobId: job.id, syncRunId: run.id };
  }),
  runs: H.sources.runs.handler(async ({ input: { params, query }, context: c }) => {
    await M.authSource(c, params.sourceId);
    return requireCursorPage(await K.listSyncRuns(c.db, params.sourceId, pageOptions(query)));
  }),
  runItems: H.sources.runItems.handler(async ({ input: { params, query }, context: c }) => {
    const source = await M.authSource(c, params.sourceId);
    const R = schema.knowledgeSyncRuns;
    const [run] = await c.db
      .select({ id: R.id })
      .from(R)
      .where(and(eq(R.id, params.syncRunId), eq(R.sourceId, source.id)))
      .limit(1);
    if (!run) throw new AppError('NOT_FOUND', '同步记录不存在或不属于该来源');
    return requireCursorPage(
      await K.listSyncItems(c.db, run.id, { ...pageOptions(query), ...M.defined({ status: query.status }) }),
    );
  }),
};
