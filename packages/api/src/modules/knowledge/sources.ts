import { AppError, decryptSecrets, encryptSecrets } from '@agentport/core';
import { repo, schema } from '@agentport/db';
import {
  type KnowledgeSourceInput,
  knowledgeSourceInputSchema,
  knowledgeSourceRangeExternalIdMax,
} from '@agentport/shared';
import { and, eq } from 'drizzle-orm';
import { isPgCode } from '../../http/errors.js';
import { pageOptions, requireCursorPage } from '../../http/pagination.js';
import { INVALID_CRON_MESSAGE, isSchedulableCron } from '../../lib/cron.js';
import * as M from './common.js';

type SourceRow = typeof schema.knowledgeSources.$inferSelect;
type RangeRow = typeof schema.knowledgeSourceRanges.$inferSelect;
type SrcType = SourceRow['type'];

const K = repo.knowledge;
const SENSITIVE_KEY = /(token|secret|password|apikey|credential)/i;
const SAFE_TOKEN = /^[A-Za-z0-9._-]+$/;
const UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
const POSITIVE_ID = /^[1-9][0-9]*$/;
const GITHUB_OWNER = /^[A-Za-z0-9-]+$/;
const GITHUB_REPO = /^[A-Za-z0-9._-]+$/;
const ENCODED_PATH_BREAK = /%(25)*(2f|5c|00)/i;
const BASE_URL_INVALID = 'config.baseUrl 不是合法 URL';

const RANGE_KINDS: Partial<Record<SrcType, readonly string[]>> = {
  lark_wiki: ['wiki_space', 'wiki_node'],
  lark_drive: ['drive_folder'],
  notion: ['notion_page', 'notion_database', 'notion_data_source'],
  confluence: ['confluence_space', 'confluence_page'],
  yuque: ['yuque_repo'],
  dingtalk: ['dingtalk_workspace', 'dingtalk_node'],
  ima: ['ima_kb'],
  seafile: ['seafile_repo'],
  nextcloud: ['nextcloud_path'],
};
const IDENTITY_FIELDS: Partial<Record<SrcType, readonly string[]>> = {
  lark_wiki: ['appId'],
  lark_drive: ['appId'],
  confluence: ['authMode', 'baseUrl', 'email', 'cloudId'],
  dingtalk: ['clientId', 'operatorUnionId'],
  ima: ['clientId'],
  seafile: ['baseUrl'],
  nextcloud: ['baseUrl', 'username'],
};

const safeRel = (v: string) =>
  v.length > 0 &&
  !v.startsWith('/') &&
  !v.endsWith('/') &&
  !/[\\\0?#]/.test(v) &&
  !ENCODED_PATH_BREAK.test(v) &&
  v.split('/').every((p) => p !== '' && p !== '.' && p !== '..');

type SrcRule = {
  cfg?: readonly string[];
  sec?: readonly string[];
  url?: 'opt' | 'req' | 'site';
  id?: [ok: (id: string) => boolean, msg: (id: string) => string];
};
const RULES: Partial<Record<SrcType, SrcRule>> = {
  feishu_wiki: { cfg: ['appId'], sec: ['appSecret'], url: 'opt' },
  feishu_drive: { cfg: ['appId'], sec: ['appSecret'], url: 'opt' },
  gitlab: { cfg: ['projectId', 'ref'], sec: ['token'], url: 'req' },
  github: { cfg: ['projectId'], sec: ['token'], url: 'opt' },
  lark_wiki: {
    cfg: ['appId'],
    sec: ['appSecret'],
    id: [(i) => SAFE_TOKEN.test(i), (i) => `范围 ${i} 不是合法的 Lark token`],
  },
  lark_drive: {
    cfg: ['appId'],
    sec: ['appSecret'],
    id: [(i) => SAFE_TOKEN.test(i), (i) => `范围 ${i} 不是合法的 Lark token`],
  },
  notion: { sec: ['apiKey'], id: [(i) => UUID.test(i), (i) => `范围 ${i} 不是合法的 Notion UUID`] },
  confluence: {
    url: 'site',
    id: [(i) => POSITIVE_ID.test(i), (i) => `范围 ${i} 必须是 Confluence 数字 ID`],
  },
  yuque: {
    sec: ['apiToken'],
    id: [
      (i) => POSITIVE_ID.test(i) && Number.isSafeInteger(Number(i)),
      (i) => `范围 ${i} 必须是正整数知识库 ID`,
    ],
  },
  dingtalk: { cfg: ['clientId', 'operatorUnionId'], sec: ['clientSecret'] },
  ima: { cfg: ['clientId'], sec: ['apiKey'] },
  seafile: {
    sec: ['apiToken'],
    url: 'site',
    id: [(i) => UUID.test(i), (i) => `范围 ${i} 必须是 Seafile 库 UUID`],
  },
  nextcloud: {
    cfg: ['username'],
    sec: ['appPassword'],
    url: 'site',
    id: [
      (p) => p === '/' || (p.startsWith('/') && safeRel(p.slice(1))),
      (p) => `范围 ${p} 必须是账号根目录下的绝对路径`,
    ],
  },
};

const toSource = ({ secretsEncrypted, config, lastSyncAt, ...r }: SourceRow, ranges: RangeRow[]) =>
  M.withDates({
    ...r,
    config: Object.fromEntries(Object.entries(config).filter(([k]) => !SENSITIVE_KEY.test(k))),
    hasSecret: secretsEncrypted !== null,
    lastSyncAt: lastSyncAt?.toISOString() ?? null,
    ranges: ranges.map(({ sourceId: _s, ...rng }) => rng),
  });

function siteUrlIssue(v: unknown): string | null {
  const raw = typeof v === 'string' ? v.trim() : '';
  if (!raw) return '缺少 config.baseUrl';
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return BASE_URL_INVALID;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'config.baseUrl 只支持 http/https';
  if (u.username || u.password) return 'config.baseUrl 不能包含账号密码';
  return u.search || u.hash ? 'config.baseUrl 不能包含查询串或片段' : null;
}

function configIssues(
  type: SrcType,
  config: Record<string, unknown>,
  secrets: Record<string, string> | null,
  ranges: Array<{
    kind: string;
    externalId: string;
    ref: string | null;
    paths: string[];
    enabled: boolean;
  }>,
): string[] {
  const issues: string[] = [];
  const text = (k: string) => (typeof config[k] === 'string' ? config[k].trim() : '');
  const validUrl = (v: string) => {
    try {
      new URL(v);
      return true;
    } catch {
      return false;
    }
  };
  if (!ranges.length) issues.push('来源至少需要一个范围');
  else if (!ranges.some((r) => r.enabled)) issues.push('至少需要一个启用的范围');

  const allowed = RANGE_KINDS[type];
  if (allowed) {
    const maxId = (knowledgeSourceRangeExternalIdMax as Partial<Record<SrcType, number>>)[type];
    for (const r of ranges) {
      if (maxId !== undefined && r.externalId.length > maxId)
        issues.push(`范围 ${r.externalId.slice(0, 40)} 的 ID 超过 ${maxId} 字符`);
      if (r.ref !== null) issues.push(`范围 ${r.externalId} 不应填写 ref`);
      if (type === 'seafile') {
        if (new Set(r.paths).size !== r.paths.length)
          issues.push(`范围 ${r.externalId} 的目录不能重复`);
        for (const p of r.paths)
          if (!safeRel(p)) issues.push(`范围 ${r.externalId} 的目录 ${p} 必须是库内相对路径`);
      } else if (r.paths.length) issues.push(`范围 ${r.externalId} 不支持 paths`);
      if (r.enabled && !allowed.includes(r.kind))
        issues.push(`范围 ${r.externalId} 的类型必须属于 ${allowed.join('、')}（当前 ${r.kind}）`);
    }
  }

  const rule = RULES[type];
  const enabled = ranges.filter((r) => r.enabled);
  if (rule?.url === 'site') {
    const u = siteUrlIssue(config.baseUrl);
    if (u) issues.push(u);
  } else if (rule?.url === 'req' && !validUrl(text('baseUrl'))) issues.push(BASE_URL_INVALID);
  else if (rule?.url === 'opt' && text('baseUrl') && !validUrl(text('baseUrl')))
    issues.push(BASE_URL_INVALID);
  for (const k of rule?.cfg ?? []) if (!text(k)) issues.push(`缺少 config.${k}`);
  for (const k of rule?.sec ?? []) if (!secrets?.[k]) issues.push(`缺少凭证 ${k}`);
  if (rule?.id) {
    const [ok, msg] = rule.id;
    for (const r of enabled) if (!ok(r.externalId)) issues.push(msg(r.externalId));
  }
  if (type === 'github') {
    for (const r of enabled) {
      if (r.kind !== 'github_repo') {
        issues.push(`范围 ${r.externalId} 的类型必须是仓库（github_repo）`);
        continue;
      }
      const [o, n, ...rest] = r.externalId.split('/');
      if (
        rest.length ||
        !o ||
        !n ||
        !GITHUB_OWNER.test(o) ||
        !GITHUB_REPO.test(n) ||
        n === '.' ||
        n === '..'
      )
        issues.push(
          `范围 ${r.externalId} 需为 owner/repo（owner 仅字母、数字、连字符，repo 不能是 . 或 ..）`,
        );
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

const encryptIfAny = async (d: M.KnowledgeDeps, s: Record<string, string> | undefined) =>
  s === undefined
    ? undefined
    : Object.keys(s).length
      ? await encryptSecrets(s, d.config.APP_SECRET_KEY)
      : null;
const assertCron = (cron: string | null | undefined) => {
  if (cron != null && !isSchedulableCron(cron, 'UTC'))
    throw new AppError('INVALID_INPUT', INVALID_CRON_MESSAGE, { path: '/syncCron' });
};

export const baseSourceHandlers = {
  sources: M.os.bases.sources.handler(async ({ input, context }) => {
    await M.authBase(context, input.params.id);
    const page = requireCursorPage(
      await K.listSources(context.db, input.params.id, pageOptions(input.query)),
    );
    const bySource = await K.listRangesBySourceIds(
      context.db,
      page.items.map((r) => r.id),
    );
    return {
      items: page.items.map((r) => toSource(r, bySource.get(r.id) ?? [])),
      nextCursor: page.nextCursor,
    };
  }),
  createSource: M.os.bases.createSource.handler(async ({ input, context }) => {
    const base = await M.authBase(context, input.params.id, 'knowledge.sources.manage');
    const b = input.body;
    assertCron(b.syncCron);
    const issues = configIssues(b.type, b.config, b.secrets, b.ranges);
    if (issues.length) throw new AppError('INVALID_INPUT', issues.join('；'));
    const { source, ranges } = await K.createSource(context.db, {
      ...b,
      baseId: base.id,
      secretsEncrypted: (await encryptIfAny(M.depsOf(context), b.secrets)) ?? null,
    });
    return toSource(source, ranges);
  }),
};

export const sourceHandlers = {
  update: M.os.sources.update.handler(async ({ input, context }) => {
    const source = await M.authSource(context, input.params.sourceId, 'knowledge.sources.manage');
    const ranges = await K.listRanges(context.db, source.id);
    const d = M.depsOf(context);
    const b = input.body;
    assertCron(b.syncCron);
    if (b.config !== undefined) {
      const norm = (v: unknown) => (typeof v === 'string' ? v.trim() : (v ?? null));
      const idIssues = (IDENTITY_FIELDS[source.type] ?? [])
        .filter((f) => norm(source.config[f]) !== norm(b.config?.[f]))
        .map((f) => `连接身份字段 config.${f} 创建后不可修改，请新建来源`);
      if (idIssues.length) throw new AppError('INVALID_INPUT', idIssues.join('；'));
    }
    let parsed: KnowledgeSourceInput | null = null;
    if (b.config !== undefined || b.secrets !== undefined || b.ranges !== undefined) {
      const stored = source.secretsEncrypted
        ? await decryptSecrets(source.secretsEncrypted, d.config.APP_SECRET_KEY).catch(() => null)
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
        throw new AppError(
          'INVALID_INPUT',
          i?.message ?? '配置不合法',
          path ? { path } : undefined,
        );
      }
      parsed = res.data;
      const issues = configIssues(source.type, parsed.config, parsed.secrets, parsed.ranges);
      if (issues.length) throw new AppError('INVALID_INPUT', issues.join('；'));
    }
    const encrypted = await encryptIfAny(
      d,
      parsed && b.secrets !== undefined ? (parsed.secrets as Record<string, string>) : undefined,
    );
    try {
      const result = await K.replaceSourceScope(
        d.db,
        source.id,
        M.defined({
          name: b.name,
          config: parsed && b.config !== undefined ? parsed.config : undefined,
          secretsEncrypted: encrypted,
          status: b.status,
          syncCron: b.syncCron,
          ranges: parsed && b.ranges !== undefined ? parsed.ranges : undefined,
        }),
      );
      return {
        ...toSource(result.source, result.ranges),
        disabledDocumentIds: result.disabledDocumentIds,
      };
    } catch (err) {
      if (isPgCode(err, '23505')) throw new AppError('CONFLICT', '存在重复的来源范围');
      throw err;
    }
  }),
  remove: M.os.sources.remove.handler(async ({ input, context }) => {
    await M.authSource(context, input.params.sourceId, 'knowledge.sources.manage');
    const r = await K.deleteSource(context.db, input.params.sourceId, input.query.documents);
    if (!r) M.notFound('来源');
    return r;
  }),
  test: M.os.sources.test.handler(async ({ input, context }) => {
    const source = await M.authSource(context, input.params.sourceId, 'knowledge.sources.manage');
    const ranges = await K.listRanges(context.db, source.id);
    const d = M.depsOf(context);
    const issues: string[] = [];
    let secrets: Record<string, string> | null = null;
    if (source.secretsEncrypted) {
      try {
        secrets = await decryptSecrets(source.secretsEncrypted, d.config.APP_SECRET_KEY);
      } catch {
        issues.push('已保存的凭证无法解密，请重新填写');
      }
    }
    issues.push(...configIssues(source.type, source.config, secrets, ranges));
    if (issues.length) throw new AppError('INVALID_INPUT', issues.join('；'));
    const job = await M.enqueue(
      d,
      { type: 'source_probe', sourceId: source.id },
      { baseId: source.baseId, documentId: null, sourceId: source.id },
    );
    return { jobId: job.id };
  }),
  sync: M.os.sources.sync.handler(async ({ input, context }) => {
    await M.authSource(context, input.params.sourceId, 'knowledge.execute');
    const created = await M.enqueueSourceSync(M.depsOf(context), input.params.sourceId);
    return { jobId: created.job.id, syncRunId: created.run.id };
  }),
  runs: M.os.sources.runs.handler(async ({ input, context }) => {
    await M.authSource(context, input.params.sourceId);
    return M.pageOf(
      await K.listSyncRuns(context.db, input.params.sourceId, pageOptions(input.query)),
      (r) =>
        M.withCreated({
          ...r,
          startedAt: r.startedAt?.toISOString() ?? null,
          endedAt: r.endedAt?.toISOString() ?? null,
        }),
    );
  }),
  runItems: M.os.sources.runItems.handler(async ({ input, context }) => {
    const source = await M.authSource(context, input.params.sourceId);
    const R = schema.knowledgeSyncRuns;
    const [run] = await context.db
      .select({ id: R.id })
      .from(R)
      .where(and(eq(R.id, input.params.syncRunId), eq(R.sourceId, source.id)))
      .limit(1);
    if (!run) throw new AppError('NOT_FOUND', '同步记录不存在或不属于该来源');
    return M.pageOf(
      await K.listSyncItems(context.db, run.id, {
        ...pageOptions(input.query),
        ...M.defined({ status: input.query.status }),
      }),
      M.withCreated,
    );
  }),
};
