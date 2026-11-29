import { decryptSecrets, encryptSecrets, fail } from '@agentport/core';
import { repo, schema } from '@agentport/db';
import {
  type KnowledgeSourceInput,
  knowledgeSourceInputSchema,
  knowledgeSourceRangeExternalIdMax,
} from '@agentport/shared';
import { and, eq } from 'drizzle-orm';
import { isPgCode } from '../../http/errors.js';
import { type PageQuery, pageOptions } from '../../http/pagination.js';
import { mapCursorPage } from '../../http/route-helpers.js';
import { INVALID_CRON_MESSAGE, isSchedulableCron } from '../../lib/cron.js';
import * as s from './shared.js';

type SourceRow = typeof schema.knowledgeSources.$inferSelect;
type RangeRow = typeof schema.knowledgeSourceRanges.$inferSelect;
type SourceType = SourceRow['type'];
type ConfigRange = {
  kind: string;
  externalId: string;
  ref: string | null;
  paths: string[];
  enabled: boolean;
};

const rk = repo.knowledge;
const GITHUB_OWNER = /^[A-Za-z0-9-]+$/;
const GITHUB_REPO = /^[A-Za-z0-9._-]+$/;
const SAFE_TOKEN = /^[A-Za-z0-9._-]+$/;
const UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
const POSITIVE_ID = /^[1-9][0-9]*$/;
const ENCODED_PATH_BREAK = /%(25)*(2f|5c|00)/i;
const BASE_URL_INVALID_MESSAGE = 'config.baseUrl 不是合法 URL';
const SENSITIVE_KEY = /(token|secret|password|apikey|credential)/i;

const missCred = (k: string) => `缺少凭证 ${k}`;
const missCfg = (k: string) => `缺少 config.${k}`;
const textOf = (cfg: Record<string, unknown>, k: string) =>
  typeof cfg[k] === 'string' ? cfg[k].trim() : '';
const validUrl = (raw: string) => {
  try {
    new URL(raw);
    return true;
  } catch {
    return false;
  }
};
const safeRelPath = (v: string) =>
  Boolean(v) &&
  !v.startsWith('/') &&
  !v.endsWith('/') &&
  !/[\\\0?#]/.test(v) &&
  !ENCODED_PATH_BREAK.test(v) &&
  v.split('/').every((p) => p !== '' && p !== '.' && p !== '..');

function siteUrlIssue(val: unknown): string | null {
  const raw = typeof val === 'string' ? val.trim() : '';
  if (!raw) return missCfg('baseUrl');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return BASE_URL_INVALID_MESSAGE;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    return 'config.baseUrl 只支持 http/https';
  if (url.username || url.password) return 'config.baseUrl 不能包含账号密码';
  if (url.search || url.hash) return 'config.baseUrl 不能包含查询串或片段';
  return null;
}

type SourceSpec = {
  requiredConfig?: readonly string[];
  requiredSecret?: string;
  baseUrl?: 'optional' | 'required' | 'site';
  identityFields?: readonly string[];
  rangeKinds?: readonly string[];
  allowPaths?: boolean;
  validateRange?: (range: ConfigRange) => string | null;
  validateCustom?: (
    cfg: Record<string, unknown>,
    secrets: Record<string, string> | null,
  ) => string[];
};

const larkCheck = (r: ConfigRange) =>
  SAFE_TOKEN.test(r.externalId) ? null : `范围 ${r.externalId} 不是合法的 Lark token`;

const SOURCE_SPECS: Partial<Record<SourceType, SourceSpec>> = {
  feishu_wiki: { requiredConfig: ['appId'], requiredSecret: 'appSecret', baseUrl: 'optional' },
  feishu_drive: { requiredConfig: ['appId'], requiredSecret: 'appSecret', baseUrl: 'optional' },
  gitlab: { requiredConfig: ['projectId', 'ref'], requiredSecret: 'token', baseUrl: 'required' },
  github: {
    requiredConfig: ['projectId'],
    requiredSecret: 'token',
    baseUrl: 'optional',
    validateRange: (r) => {
      if (r.kind !== 'github_repo') return `范围 ${r.externalId} 的类型必须是仓库（github_repo）`;
      const [owner, repoName, ...rest] = r.externalId.split('/');
      const bad =
        rest.length > 0 ||
        !owner ||
        !repoName ||
        !GITHUB_OWNER.test(owner) ||
        !GITHUB_REPO.test(repoName) ||
        repoName === '.' ||
        repoName === '..';
      return bad
        ? `范围 ${r.externalId} 需为 owner/repo（owner 仅字母、数字、连字符，repo 不能是 . 或 ..）`
        : null;
    },
  },
  lark_wiki: {
    requiredConfig: ['appId'],
    requiredSecret: 'appSecret',
    identityFields: ['appId'],
    rangeKinds: ['wiki_space', 'wiki_node'],
    validateRange: larkCheck,
  },
  lark_drive: {
    requiredConfig: ['appId'],
    requiredSecret: 'appSecret',
    identityFields: ['appId'],
    rangeKinds: ['drive_folder'],
    validateRange: larkCheck,
  },
  notion: {
    requiredSecret: 'apiKey',
    rangeKinds: ['notion_page', 'notion_database', 'notion_data_source'],
    validateRange: (r) =>
      UUID.test(r.externalId) ? null : `范围 ${r.externalId} 不是合法的 Notion UUID`,
  },
  confluence: {
    baseUrl: 'site',
    identityFields: ['authMode', 'baseUrl', 'email', 'cloudId'],
    rangeKinds: ['confluence_space', 'confluence_page'],
    validateRange: (r) =>
      POSITIVE_ID.test(r.externalId) ? null : `范围 ${r.externalId} 必须是 Confluence 数字 ID`,
    validateCustom: (cfg, secrets) => {
      const issues: string[] = [];
      const mode = textOf(cfg, 'authMode');
      if (mode !== 'cloud_basic' && mode !== 'cloud_scoped' && mode !== 'dc_pat')
        issues.push('config.authMode 必须是 cloud_basic、cloud_scoped 或 dc_pat');
      if (mode === 'cloud_basic' || mode === 'cloud_scoped') {
        if (!textOf(cfg, 'email')) issues.push(missCfg('email'));
        if (!secrets?.apiToken) issues.push(missCred('apiToken'));
        if (secrets?.pat) issues.push('凭证 pat 仅用于 dc_pat 模式');
        if (mode === 'cloud_scoped' && !textOf(cfg, 'cloudId')) issues.push(missCfg('cloudId'));
      } else if (mode === 'dc_pat') {
        if (!secrets?.pat) issues.push(missCred('pat'));
        if (secrets?.apiToken) issues.push('凭证 apiToken 仅用于 Cloud 模式');
      }
      return issues;
    },
  },
  yuque: {
    requiredSecret: 'apiToken',
    rangeKinds: ['yuque_repo'],
    validateRange: (r) =>
      POSITIVE_ID.test(r.externalId) && Number.isSafeInteger(Number(r.externalId))
        ? null
        : `范围 ${r.externalId} 必须是正整数知识库 ID`,
  },
  dingtalk: {
    requiredConfig: ['clientId', 'operatorUnionId'],
    requiredSecret: 'clientSecret',
    identityFields: ['clientId', 'operatorUnionId'],
    rangeKinds: ['dingtalk_workspace', 'dingtalk_node'],
  },
  ima: {
    requiredConfig: ['clientId'],
    requiredSecret: 'apiKey',
    identityFields: ['clientId'],
    rangeKinds: ['ima_kb'],
  },
  seafile: {
    requiredSecret: 'apiToken',
    baseUrl: 'site',
    identityFields: ['baseUrl'],
    rangeKinds: ['seafile_repo'],
    allowPaths: true,
    validateRange: (r) =>
      UUID.test(r.externalId) ? null : `范围 ${r.externalId} 必须是 Seafile 库 UUID`,
  },
  nextcloud: {
    requiredConfig: ['username'],
    requiredSecret: 'appPassword',
    baseUrl: 'site',
    identityFields: ['baseUrl', 'username'],
    rangeKinds: ['nextcloud_path'],
    validateRange: (r) =>
      r.externalId === '/' || (r.externalId.startsWith('/') && safeRelPath(r.externalId.slice(1)))
        ? null
        : `范围 ${r.externalId} 必须是账号根目录下的绝对路径`,
  },
};

function configIssues(
  type: SourceType,
  config: Record<string, unknown>,
  secrets: Record<string, string> | null,
  ranges: ConfigRange[],
) {
  const issues: string[] = [];
  if (!ranges.length) issues.push('来源至少需要一个范围');
  else if (!ranges.some((r) => r.enabled)) issues.push('至少需要一个启用的范围');
  const spec = SOURCE_SPECS[type];
  if (!spec) return issues;
  if (spec.rangeKinds) {
    const maxExt = (knowledgeSourceRangeExternalIdMax as Partial<Record<SourceType, number>>)[type];
    for (const r of ranges) {
      if (maxExt !== undefined && r.externalId.length > maxExt)
        issues.push(`范围 ${r.externalId.slice(0, 40)} 的 ID 超过 ${maxExt} 字符`);
      if (r.ref !== null) issues.push(`范围 ${r.externalId} 不应填写 ref`);
      if (spec.allowPaths) {
        if (new Set(r.paths).size !== r.paths.length)
          issues.push(`范围 ${r.externalId} 的目录不能重复`);
        for (const p of r.paths)
          if (!safeRelPath(p)) issues.push(`范围 ${r.externalId} 的目录 ${p} 必须是库内相对路径`);
      } else if (r.paths.length > 0) issues.push(`范围 ${r.externalId} 不支持 paths`);
      if (r.enabled && !spec.rangeKinds.includes(r.kind))
        issues.push(
          `范围 ${r.externalId} 的类型必须属于 ${spec.rangeKinds.join('、')}（当前 ${r.kind}）`,
        );
    }
  }
  for (const k of spec.requiredConfig ?? []) if (!textOf(config, k)) issues.push(missCfg(k));
  if (spec.requiredSecret && !secrets?.[spec.requiredSecret])
    issues.push(missCred(spec.requiredSecret));
  if (spec.baseUrl === 'site') {
    const issue = siteUrlIssue(config.baseUrl);
    if (issue) issues.push(issue);
  } else if (
    (spec.baseUrl === 'required' || (spec.baseUrl === 'optional' && textOf(config, 'baseUrl'))) &&
    !validUrl(textOf(config, 'baseUrl'))
  )
    issues.push(BASE_URL_INVALID_MESSAGE);
  if (spec.validateCustom) issues.push(...spec.validateCustom(config, secrets));
  if (spec.validateRange) {
    for (const r of ranges) {
      const issue = r.enabled ? spec.validateRange(r) : null;
      if (issue) issues.push(issue);
    }
  }
  return issues;
}

const toSource = (row: SourceRow, ranges: RangeRow[]) => {
  const { secretsEncrypted, config, ...rest } = row;
  return s.isoDates({
    ...rest,
    config: Object.fromEntries(Object.entries(config).filter(([k]) => !SENSITIVE_KEY.test(k))),
    hasSecret: secretsEncrypted !== null,
    ranges: ranges.map(({ id, kind, externalId, ref, paths, enabled }) => ({
      id,
      kind,
      externalId,
      ref,
      paths,
      enabled,
    })),
  });
};

const assertCron = (cron: string | null | undefined) => {
  if (cron !== undefined && cron !== null && !isSchedulableCron(cron, 'UTC'))
    fail('INVALID_INPUT', INVALID_CRON_MESSAGE, { path: '/syncCron' });
};
const encryptIfAny = async (deps: s.KnowledgeDeps, secrets: Record<string, string> | undefined) =>
  secrets === undefined
    ? undefined
    : Object.keys(secrets).length > 0
      ? encryptSecrets(secrets, deps.config.APP_SECRET_KEY)
      : null;
const decryptOrNull = async (deps: s.KnowledgeDeps, encrypted: string | null) => {
  if (!encrypted) return null;
  try {
    return await decryptSecrets(encrypted, deps.config.APP_SECRET_KEY);
  } catch {
    return null;
  }
};

export async function listSources(deps: s.KnowledgeDeps, id: string, query: PageQuery) {
  if (!(await rk.getBase(deps.db, id))) s.notFound('知识库');
  const page = await rk.listSources(deps.db, id, pageOptions(query));
  const ids = page?.items.map((r) => r.id) ?? [];
  const rangesBySource = await rk.listRangesBySourceIds(deps.db, ids);
  return mapCursorPage(page, (row) => toSource(row, rangesBySource.get(row.id) ?? []));
}

export async function createSource(deps: s.KnowledgeDeps, id: string, input: KnowledgeSourceInput) {
  if (!(await rk.getBase(deps.db, id))) s.notFound('知识库');
  assertCron(input.syncCron);
  const issues = configIssues(input.type, input.config, input.secrets, input.ranges);
  if (issues.length > 0) fail('INVALID_INPUT', issues.join('；'));
  const { source, ranges } = await rk.createSource(deps.db, {
    baseId: id,
    type: input.type,
    name: input.name,
    config: input.config,
    secretsEncrypted: (await encryptIfAny(deps, input.secrets)) ?? null,
    syncCron: input.syncCron,
    ranges: input.ranges,
  });
  return toSource(source, ranges);
}

export async function updateSource(
  deps: s.KnowledgeDeps,
  sourceId: string,
  body: s.KIn['sources']['update']['body'],
) {
  const source = (await rk.getSource(deps.db, sourceId)) ?? s.notFound('来源');
  const ranges = await rk.listRanges(deps.db, source.id);
  assertCron(body.syncCron);
  if (body.config !== undefined) {
    const norm = (v: unknown) => (typeof v === 'string' ? v.trim() : (v ?? null));
    const issues = (SOURCE_SPECS[source.type]?.identityFields ?? [])
      .filter((f) => norm(source.config[f]) !== norm(body.config?.[f]))
      .map((f) => `连接身份字段 config.${f} 创建后不可修改，请新建来源`);
    if (issues.length > 0) fail('INVALID_INPUT', issues.join('；'));
  }

  let parsed: KnowledgeSourceInput | null = null;
  if (body.config !== undefined || body.secrets !== undefined || body.ranges !== undefined) {
    const check = knowledgeSourceInputSchema.safeParse({
      type: source.type,
      name: body.name ?? source.name,
      syncCron: body.syncCron === undefined ? source.syncCron : body.syncCron,
      config: body.config ?? source.config,
      secrets: body.secrets ?? (await decryptOrNull(deps, source.secretsEncrypted)) ?? {},
      ranges: body.ranges ?? ranges,
    });
    if (!check.success) {
      const issue = check.error.issues[0];
      const path = issue?.path.length ? { path: issue.path.join('.') } : undefined;
      fail('INVALID_INPUT', issue?.message ?? '配置不合法', path);
    }
    const issues = configIssues(
      source.type,
      check.data.config,
      check.data.secrets,
      check.data.ranges,
    );
    if (issues.length > 0) fail('INVALID_INPUT', issues.join('；'));
    parsed = check.data;
  }

  const secretIn =
    parsed !== null && body.secrets !== undefined
      ? (parsed.secrets as Record<string, string>)
      : undefined;
  const encrypted = await encryptIfAny(deps, secretIn);
  try {
    const patch = s.compactPatch({
      name: body.name,
      config: parsed !== null && body.config !== undefined ? parsed.config : undefined,
      secretsEncrypted: encrypted,
      status: body.status,
      syncCron: body.syncCron,
      ranges: parsed !== null && body.ranges !== undefined ? parsed.ranges : undefined,
    });
    const res = await rk.replaceSourceScope(deps.db, source.id, patch);
    return { ...toSource(res.source, res.ranges), disabledDocumentIds: res.disabledDocumentIds };
  } catch (err) {
    if (isPgCode(err, '23505')) fail('CONFLICT', '存在重复的来源范围');
    throw err;
  }
}

export async function testSource(deps: s.KnowledgeDeps, sourceId: string) {
  const source = (await rk.getSource(deps.db, sourceId)) ?? s.notFound('来源');
  const ranges = await rk.listRanges(deps.db, source.id);
  const issues: string[] = [];
  let secrets: Record<string, string> | null = null;
  if (source.secretsEncrypted) {
    secrets = await decryptOrNull(deps, source.secretsEncrypted);
    if (!secrets) issues.push('已保存的凭证无法解密，请重新填写');
  }
  issues.push(...configIssues(source.type, source.config, secrets, ranges));
  if (issues.length > 0) fail('INVALID_INPUT', issues.join('；'));
  const refs = { baseId: source.baseId, documentId: null, sourceId: source.id };
  const job = await s.enqueue(deps, { type: 'source_probe', sourceId: source.id }, refs);
  return { jobId: job.id };
}

export async function syncSource(deps: s.KnowledgeDeps, sourceId: string) {
  const created = await s.enqueueSourceSync(deps, sourceId);
  return { jobId: created.job.id, syncRunId: created.run.id };
}

export const deleteSource = async (d: s.KnowledgeDeps, id: string, docs: 'keep' | 'delete') =>
  (await rk.deleteSource(d.db, id, docs)) ?? s.notFound('来源');
export const listSourceRuns = async (d: s.KnowledgeDeps, id: string, q: PageQuery) =>
  mapCursorPage(await rk.listSyncRuns(d.db, id, pageOptions(q)), s.isoDates);

export async function listSourceRunItems(
  deps: s.KnowledgeDeps,
  sourceId: string,
  syncRunId: string,
  query: s.KIn['sources']['runItems']['query'],
) {
  const source = (await rk.getSource(deps.db, sourceId)) ?? s.notFound('来源');
  const tr = schema.knowledgeSyncRuns;
  const [run] = await deps.db
    .select({ id: tr.id })
    .from(tr)
    .where(and(eq(tr.id, syncRunId), eq(tr.sourceId, source.id)))
    .limit(1);
  if (!run) fail('NOT_FOUND', '同步记录不存在或不属于该来源');
  const opts = { ...pageOptions(query), ...s.compactPatch({ status: query.status }) };
  return mapCursorPage(await rk.listSyncItems(deps.db, run.id, opts), s.isoDates);
}
