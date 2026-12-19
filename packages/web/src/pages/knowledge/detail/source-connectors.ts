import {
  type KnowledgeSourceInput,
  knowledgeSourceRangeKindSchema,
  knowledgeSourceStatusSchema,
} from '@agentport/shared';
import {
  BookMarked,
  BookOpen,
  CircleHelp,
  Cloud,
  Code,
  Feather,
  FolderArchive,
  GitFork,
  LibraryBig,
  MessageSquare,
  NotebookText,
  Rss,
} from 'lucide-react';
import { z } from 'zod';

import { splitCsv } from '../../../components/knowledge/knowledge-common.js';
import type { KnowledgeSource } from '../../../lib/api.js';

export type SourceType = KnowledgeSourceInput['type'];
export type RangeKind = KnowledgeSourceInput['ranges'][number]['kind'];
export type AuthMode = 'cloud_basic' | 'cloud_scoped' | 'dc_pat';
export type FieldKey =
  'appId' | 'baseUrl' | 'email' | 'cloudId' | 'username' | 'operatorUnionId' | 'clientId' | 'corpId';
type CredKey = 'token' | 'appSecret' | 'apiKey' | 'apiToken' | 'pat' | 'clientSecret' | 'appPassword' | 'corpSecret';
type CredSpec = { key: CredKey; label: string; desc?: string };
export type FieldSpec = {
  key: FieldKey;
  label: string;
  identity?: boolean;
  required?: boolean | ((m: AuthMode) => boolean);
  visible?: (m: AuthMode) => boolean;
  placeholder?: string;
  colSpan2?: boolean;
};
export type ConnectorSpec = {
  label: string;
  description: string;
  icon: typeof Code;
  ranges: RangeKind[];
  cred?: CredSpec | ((m: AuthMode) => CredSpec);
  fields?: FieldSpec[];
  note?: string;
};

const APP_SECRET: CredSpec = { key: 'appSecret', label: 'App Secret' };
const FEISHU_FIELDS: FieldSpec[] = [
  { key: 'appId', label: 'App ID' },
  { key: 'baseUrl', label: 'Base URL', required: false, placeholder: '留空使用官方地址', colSpan2: true },
];
const LARK_FIELDS: FieldSpec[] = [{ key: 'appId', label: 'App ID', identity: true }];
const LARK_NOTE = '使用 Lark 应用（open.larksuite.com），与飞书应用不互通。';

const spec = (
  label: string,
  description: string,
  icon: typeof Code,
  ranges: RangeKind[],
  extra?: Pick<ConnectorSpec, 'cred' | 'fields' | 'note'>,
): ConnectorSpec => ({ label, description, icon, ranges, ...extra });

export const CONNECTORS: Record<SourceType, ConnectorSpec> = {
  github: spec('GitHub', '读取仓库指定分支与路径下的文本文件', Code, ['github_repo'], {
    cred: { key: 'token', label: 'Access Token', desc: '需要 Contents 只读权限；私有仓库还需 Metadata 只读。' },
    fields: [{ key: 'baseUrl', label: 'API 地址', required: false, placeholder: 'https://api.github.com' }],
  }),
  gitlab: spec('GitLab', '读取项目指定分支与路径下的文本文件', GitFork, ['gitlab_project'], {
    cred: { key: 'token', label: 'Access Token' },
    fields: [{ key: 'baseUrl', label: '实例 URL', placeholder: 'https://gitlab.example.com' }],
  }),
  feishu_wiki: spec('飞书知识库', '同步知识空间或知识节点下的文档', BookOpen, ['wiki_space', 'wiki_node'], {
    cred: APP_SECRET,
    fields: FEISHU_FIELDS,
  }),
  feishu_drive: spec('飞书云盘', '同步云盘目录中的文件', Cloud, ['drive_folder'], {
    cred: APP_SECRET,
    fields: FEISHU_FIELDS,
  }),
  lark_wiki: spec('Lark 知识库', '使用 Lark 应用同步知识空间或知识节点', BookOpen, ['wiki_space', 'wiki_node'], {
    cred: APP_SECRET,
    fields: LARK_FIELDS,
    note: LARK_NOTE,
  }),
  lark_drive: spec('Lark 云盘', '使用 Lark 应用同步云盘目录中的文件', Cloud, ['drive_folder'], {
    cred: APP_SECRET,
    fields: LARK_FIELDS,
    note: LARK_NOTE,
  }),
  notion: spec(
    'Notion',
    '同步页面、数据库与数据源',
    NotebookText,
    ['notion_page', 'notion_database', 'notion_data_source'],
    {
      cred: { key: 'apiKey', label: 'Integration Token' },
      note: '连接需有读取权限，目标页面或数据库已共享给该连接。',
    },
  ),
  confluence: spec('Confluence', '同步空间或页面及附件', BookMarked, ['confluence_space', 'confluence_page'], {
    cred: (m) =>
      m === 'dc_pat' ? { key: 'pat', label: 'Personal Access Token' } : { key: 'apiToken', label: 'API Token' },
    fields: [
      { key: 'baseUrl', label: '站点 URL', identity: true, placeholder: 'https://example.atlassian.net' },
      { key: 'email', label: 'Email', identity: true, required: (m) => m !== 'dc_pat', visible: (m) => m !== 'dc_pat' },
      {
        key: 'cloudId',
        label: 'Cloud ID',
        identity: true,
        required: (m) => m === 'cloud_scoped',
        visible: (m) => m === 'cloud_scoped',
      },
    ],
    note: 'Cloud 使用 Email + API Token；Data Center 使用 PAT。认证模式与站点在创建后不可修改。',
  }),
  yuque: spec('语雀', '同步知识库文档', Feather, ['yuque_repo'], {
    cred: { key: 'apiToken', label: 'Token', desc: 'Token 权益以语雀账号为准。' },
    note: '知识库 ID 为语雀的数字 ID，不是 namespace 或 slug。',
  }),
  dingtalk: spec('钉钉', '同步知识空间或节点文档', MessageSquare, ['dingtalk_workspace', 'dingtalk_node'], {
    cred: { key: 'clientSecret', label: 'Client Secret' },
    fields: [
      { key: 'clientId', label: 'Client ID', identity: true },
      { key: 'operatorUnionId', label: '操作者 Union ID', identity: true },
    ],
  }),
  ima: spec('IMA', '同步指定知识库的媒体与笔记', LibraryBig, ['ima_kb'], {
    cred: { key: 'apiKey', label: 'API Key' },
    fields: [{ key: 'clientId', label: 'Client ID', identity: true }],
    note: '笔记仅作者可读；部分媒体不提供原文下载。',
  }),
  seafile: spec('Seafile', '同步 Seafile 11+ 库内目录文件', FolderArchive, ['seafile_repo'], {
    cred: { key: 'apiToken', label: 'API Token' },
    fields: [{ key: 'baseUrl', label: '实例 URL', identity: true, placeholder: 'https://seafile.example.com' }],
    note: '适用于 Seafile 11+，使用 Bearer API Token。',
  }),
  nextcloud: spec('Nextcloud', '同步账号目录文件', Cloud, ['nextcloud_path'], {
    cred: { key: 'appPassword', label: 'App 密码' },
    fields: [
      { key: 'baseUrl', label: '实例 URL', identity: true, placeholder: 'https://cloud.example.com' },
      { key: 'username', label: '用户名', identity: true },
    ],
    note: '使用账号的应用密码，不读取网页登录 Cookie。',
  }),
  wecom_drive: spec(
    '企业微信微盘',
    '同步企业微信微盘空间或目录中的文件',
    Cloud,
    ['wecom_drive_space', 'wecom_drive_folder'],
    {
      cred: { key: 'corpSecret', label: 'Corp Secret' },
      fields: [
        { key: 'corpId', label: '企业 ID (Corp ID)', identity: true },
        {
          key: 'baseUrl',
          label: 'Base URL',
          required: false,
          placeholder: '留空使用官方地址 (https://qyapi.weixin.qq.com)',
          colSpan2: true,
        },
      ],
      note: '使用企业微信自建应用凭证，需开通微盘读取权限。',
    },
  ),
  feed: spec('RSS', '抓取 Feed 最近窗口内的条目', Rss, ['feed']),
};

export const RANGE_META: Record<RangeKind, [string, string]> = {
  wiki_space: ['知识空间', '空间 ID'],
  wiki_node: ['知识节点', '节点 Token'],
  drive_folder: ['云盘目录', '目录 Token'],
  gitlab_project: ['GitLab 项目', 'Project ID'],
  github_repo: ['仓库', '仓库'],
  feed: ['Feed', 'Feed 地址'],
  notion_page: ['页面', '页面 UUID'],
  notion_database: ['数据库', '数据库 UUID'],
  notion_data_source: ['数据源', '数据源 UUID'],
  confluence_space: ['空间', '空间 ID'],
  confluence_page: ['页面', '页面 ID'],
  yuque_repo: ['知识库', '知识库 ID'],
  dingtalk_workspace: ['知识空间', '知识空间 ID'],
  dingtalk_node: ['节点', '节点 ID'],
  ima_kb: ['知识库', '知识库 ID'],
  seafile_repo: ['知识库', '库 ID'],
  nextcloud_path: ['目录', '目录路径'],
  wecom_drive_space: ['微盘空间', '空间 ID'],
  wecom_drive_folder: ['微盘目录', '目录 File ID'],
};

const UNKNOWN_CONNECTOR = spec('未知来源', '当前界面不支持这个来源类型', CircleHelp, ['feed']);
export const provOf = (t: SourceType) => CONNECTORS[t] ?? UNKNOWN_CONNECTOR;

export function sourceSummary(s: KnowledgeSource) {
  const txt = s.ranges
    .map((r) => {
      const k = r.kind as RangeKind;
      if (k === 'github_repo') return `${r.externalId}@${r.ref ?? '默认分支'}`;
      if (k === 'gitlab_project') return r.ref ? `${r.externalId}@${r.ref}` : r.externalId;
      if (k === 'seafile_repo') return `${r.externalId}:${r.paths.join(', ') || '/'}`;
      return `${RANGE_META[k][0]} ${r.externalId}`;
    })
    .join(' · ');
  return s.syncCron ? `${txt} · cron ${s.syncCron}` : txt;
}

export const credOf = (t: SourceType, m: AuthMode) => {
  const c = CONNECTORS[t]?.cred;
  return typeof c === 'function' ? c(m) : (c ?? null);
};
export const isReq = (s: FieldSpec, m: AuthMode) =>
  typeof s.required === 'function' ? s.required(m) : (s.required ?? true);
export const visFields = (t: SourceType, m: AuthMode) =>
  (provOf(t).fields ?? []).filter((f) => !f.visible || f.visible(m));

const sfPaths = (raw: string) => raw.split(',').map((p) => p.trim());
const sfIssue = (raw: string) => {
  const paths = sfPaths(raw);
  if (paths.some((p) => p === '/')) return null;
  if (!paths.length || paths.some((p) => !p.replace(/^\/+|\/+$/g, '')))
    return '每个 Seafile 范围都需要目录根；全库请填 /';
  return paths.some((p) => /[\\\0]/.test(p) || p.split('/').some((s) => s === '..'))
    ? 'Seafile 路径不能包含反斜杠或 ..'
    : null;
};

const sourceBaseSchema = z.object({
  name: z.string().trim().min(1, '请填写来源名称').max(120),
  secret: z.string(),
  fields: z.object({
    appId: z.string(),
    baseUrl: z.string(),
    email: z.string(),
    cloudId: z.string(),
    username: z.string(),
    operatorUnionId: z.string(),
    clientId: z.string(),
    corpId: z.string(),
  }),
  authMode: z.enum(['cloud_basic', 'cloud_scoped', 'dc_pat']),
  cron: z.string(),
  syncDeletions: z.boolean(),
  status: knowledgeSourceStatusSchema,
  ranges: z.array(
    z.object({
      kind: knowledgeSourceRangeKindSchema,
      externalId: z.string(),
      ref: z.string(),
      pathsText: z.string(),
      enabled: z.boolean(),
      label: z.string().optional(),
    }),
  ),
});
export type SourceForm = z.infer<typeof sourceBaseSchema>;
export type RangeRow = SourceForm['ranges'][number];

export const newRange = (kind: RangeKind): RangeRow => ({
  kind,
  externalId: '',
  ref: '',
  pathsText: kind === 'seafile_repo' ? '/' : '',
  enabled: true,
});

export const toRangeInput = (r: RangeRow): KnowledgeSourceInput['ranges'][number] => {
  const kind = r.kind as RangeKind;
  const paths =
    kind === 'seafile_repo'
      ? sfPaths(r.pathsText).some((p) => p === '/')
        ? []
        : sfPaths(r.pathsText).map((p) => p.replace(/^\/+|\/+$/g, ''))
      : kind === 'github_repo' || kind === 'gitlab_project'
        ? splitCsv(r.pathsText)
        : [];
  return { kind, externalId: r.externalId.trim(), ref: r.ref.trim() || null, paths, enabled: r.enabled };
};

export const makeSourceSchema = (type: SourceType, editing: boolean, hasSecret: boolean) =>
  sourceBaseSchema.superRefine((v, ctx) => {
    const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path, message });
    const cred = credOf(type, v.authMode);
    if (cred && !(editing && hasSecret) && !v.secret) issue(['secret'], `请填写 ${cred.label}`);
    for (const sp of visFields(type, v.authMode))
      if (isReq(sp, v.authMode) && !v.fields[sp.key].trim()) issue(['fields', sp.key], `请填写 ${sp.label}`);
    let rootErr: string | null = !v.ranges.length ? '至少需要选择一个同步范围' : null;
    v.ranges.forEach((r, i) => {
      if (!r.externalId.trim()) {
        issue(['ranges', i, 'externalId'], `请填写${RANGE_META[r.kind][1]}`);
        rootErr ??= '每个范围都需要外部 ID';
      }
      if (type === 'gitlab' && !r.ref.trim()) {
        issue(['ranges', i, 'ref'], '请填写 Ref');
        rootErr ??= '每个 GitLab 范围都需要 Ref';
      }
      const se = type === 'seafile' ? sfIssue(r.pathsText) : null;
      if (se) {
        issue(['ranges', i, 'pathsText'], se);
        rootErr ??= se;
      }
    });
    if (!rootErr && type === 'yuque' && v.ranges.some((r) => !/^[1-9]\d*$/.test(r.externalId.trim())))
      rootErr = '语雀知识库 ID 需为正整数';
    if (!rootErr && type === 'nextcloud' && v.ranges.some((r) => !r.externalId.trim().startsWith('/')))
      rootErr = 'Nextcloud 目录路径需以 / 开头';
    if (!rootErr && !v.ranges.some((r) => r.enabled)) rootErr = '至少需要一个启用的范围';
    if (rootErr) issue(['ranges', 'root'], rootErr);
  });

export function buildConnectionConfig(
  type: SourceType,
  authMode: AuthMode,
  fields: SourceForm['fields'],
  syncDeletions: boolean,
): Record<string, unknown> {
  if (type === 'feed') return {};
  const cfg: Record<string, unknown> = { syncDeletions };
  if (type === 'confluence') cfg.authMode = authMode;
  for (const sp of visFields(type, authMode)) {
    const val = fields[sp.key].trim();
    if (val || isReq(sp, authMode)) cfg[sp.key] = val;
  }
  return cfg;
}

export function buildConfig(
  type: SourceType,
  v: SourceForm,
  norm: ReturnType<typeof toRangeInput>[],
): Record<string, unknown> {
  const cfg = buildConnectionConfig(type, v.authMode, v.fields, v.syncDeletions);
  if (type === 'github' || type === 'gitlab') cfg.projectId = norm[0]?.externalId ?? '';
  if (type === 'gitlab') cfg.ref = norm.find((r) => r.ref)?.ref ?? '';
  return cfg;
}

const trimSlashes = (p: string) => p.replace(/^\/+|\/+$/g, '');

function parseGitResourceId(kind: RangeKind, externalId: string): { repoId: string; subPath: string | null } {
  if (kind !== 'github_repo' && kind !== 'gitlab_project') return { repoId: externalId, subPath: null };
  const idx = externalId.indexOf(':');
  if (idx <= 0) return { repoId: externalId, subPath: null };
  const subPath = trimSlashes(externalId.slice(idx + 1).trim());
  return { repoId: externalId.slice(0, idx).trim(), subPath: subPath || null };
}

export function computeSelectedResourceKeys(ranges: readonly RangeRow[]): Set<string> {
  const keys = new Set<string>();
  for (const r of ranges) {
    const extId = r.externalId.trim();
    if (!extId) continue;
    if (r.kind === 'github_repo' || r.kind === 'gitlab_project') {
      const paths = splitCsv(r.pathsText).map(trimSlashes).filter(Boolean);
      if (paths.length > 0) {
        for (const p of paths) keys.add(`${r.kind}:${extId}:${p}`);
        continue;
      }
    }
    keys.add(`${r.kind}:${extId}`);
  }
  return keys;
}

export function togglePickedResourceInRanges(
  current: readonly RangeRow[],
  type: SourceType,
  res: { kind: RangeKind; externalId: string; label: string },
  checked: boolean,
): RangeRow[] {
  const nonEmpty = current.filter((r) => r.externalId.trim().length > 0);
  const { repoId, subPath } = parseGitResourceId(res.kind, res.externalId);
  const matchIdx = nonEmpty.findIndex((r) => r.kind === res.kind && r.externalId.trim() === repoId);

  if (subPath !== null) {
    if (checked) {
      if (matchIdx >= 0) {
        const existing = nonEmpty[matchIdx];
        if (!existing) return nonEmpty;
        const curPaths = splitCsv(existing.pathsText).map(trimSlashes).filter(Boolean);
        if (curPaths.includes(subPath)) return nonEmpty;
        return nonEmpty.map((r, i) => (i === matchIdx ? { ...r, pathsText: [...curPaths, subPath].join(', ') } : r));
      }
      return [
        ...nonEmpty,
        {
          kind: res.kind,
          externalId: repoId,
          ref: type === 'gitlab' ? 'main' : '',
          pathsText: subPath,
          enabled: true,
          label: repoId,
        },
      ];
    }
    if (matchIdx < 0) return nonEmpty;
    const existing = nonEmpty[matchIdx];
    if (!existing) return nonEmpty;
    const remaining = splitCsv(existing.pathsText)
      .map(trimSlashes)
      .filter((p) => p && p !== subPath);
    return remaining.length > 0
      ? nonEmpty.map((r, i) => (i === matchIdx ? { ...r, pathsText: remaining.join(', ') } : r))
      : nonEmpty.filter((_, i) => i !== matchIdx);
  }

  if (checked) {
    if (matchIdx >= 0) {
      return res.kind === 'github_repo' || res.kind === 'gitlab_project'
        ? nonEmpty.map((r, i) => (i === matchIdx ? { ...r, pathsText: '', label: res.label } : r))
        : nonEmpty;
    }
    return [
      ...nonEmpty,
      {
        kind: res.kind,
        externalId: repoId,
        ref: type === 'gitlab' ? 'main' : '',
        pathsText: res.kind === 'seafile_repo' ? '/' : '',
        enabled: true,
        label: res.label,
      },
    ];
  }
  return nonEmpty.filter((_, i) => i !== matchIdx);
}
