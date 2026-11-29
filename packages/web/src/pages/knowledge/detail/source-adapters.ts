import type { KnowledgeSourceInput } from '@agentport/shared';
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
import type { KnowledgeSource } from '../../../lib/api.js';

export type RangeKind = KnowledgeSourceInput['ranges'][number]['kind'];
export type RangeDraft = Omit<KnowledgeSourceInput['ranges'][number], 'kind'> & {
  clientId: string;
  kind: RangeKind;
};

export const rangeKindLabel: Record<RangeKind, string> = {
  wiki_space: '知识空间',
  wiki_node: '知识节点',
  drive_folder: '云盘目录',
  gitlab_project: 'GitLab 项目',
  github_repo: '仓库',
  feed: 'Feed',
  notion_page: '页面',
  notion_database: '数据库',
  notion_data_source: '数据源',
  confluence_space: '空间',
  confluence_page: '页面',
  yuque_repo: '知识库',
  dingtalk_workspace: '知识空间',
  dingtalk_node: '节点',
  ima_kb: '知识库',
  seafile_repo: '知识库',
  nextcloud_path: '目录',
};

export function toRangeInput({ clientId: _clientId, ...range }: RangeDraft) {
  const paths =
    range.kind === 'seafile_repo'
      ? range.paths.some((p) => p.trim() === '/')
        ? []
        : range.paths.map((p) => p.trim().replace(/^\/+|\/+$/g, ''))
      : range.paths;
  return { ...range, externalId: range.externalId.trim(), paths };
}

export type SourceType = KnowledgeSourceInput['type'];
export type AuthMode = 'cloud_basic' | 'cloud_scoped' | 'dc_pat';
export type SourceFieldKey =
  | 'appId'
  | 'baseUrl'
  | 'email'
  | 'cloudId'
  | 'username'
  | 'operatorUnionId'
  | 'clientId';
export type SourceFieldState = Record<SourceFieldKey, string>;
export type SourceFormValues = {
  type: SourceType;
  name: string;
  secret: string;
  fields: SourceFieldState;
  authMode: AuthMode;
  cron: string;
  syncDeletions: boolean;
  status: KnowledgeSource['status'];
  ranges: RangeDraft[];
};
export type CredentialSpec = {
  key: 'token' | 'appSecret' | 'apiKey' | 'apiToken' | 'pat' | 'clientSecret' | 'appPassword';
  label: string;
  description?: string;
};
export type SourceFieldSpec = {
  key: SourceFieldKey;
  label: string;
  identity?: boolean;
  required?: boolean | ((authMode: AuthMode) => boolean);
  visible?: (authMode: AuthMode) => boolean;
  placeholder?: string;
  colSpan2?: boolean;
  afterSecret?: boolean;
};
export type SourceAdapter = {
  label: string;
  description: string;
  icon: typeof Code;
  credential: CredentialSpec | ((authMode: AuthMode) => CredentialSpec) | null;
  fields?: SourceFieldSpec[];
  hasAuthMode?: boolean;
  note?: string;
  syncDeletions?: boolean;
  rangeKinds: RangeKind[];
  requiredConfig?: SourceFieldKey[];
  optionalConfig?: SourceFieldKey[];
  buildConfig?: (
    values: SourceFormValues,
    normalized: Array<ReturnType<typeof toRangeInput>>,
  ) => Record<string, unknown>;
};

const f = (
  key: SourceFieldKey,
  label: string,
  opts?: Omit<SourceFieldSpec, 'key' | 'label'>,
): SourceFieldSpec => ({ key, label, ...opts });

const feishuCommon = {
  credential: { key: 'appSecret' as const, label: 'App Secret' },
  fields: [
    f('appId', 'App ID', { required: true }),
    f('baseUrl', 'Base URL', {
      placeholder: '留空使用官方地址',
      required: false,
      colSpan2: true,
      afterSecret: true,
    }),
  ],
  requiredConfig: ['appId'] as SourceFieldKey[],
  optionalConfig: ['baseUrl'] as SourceFieldKey[],
};

const larkCommon = {
  credential: { key: 'appSecret' as const, label: 'App Secret' },
  fields: [f('appId', 'App ID', { identity: true })],
  note: '使用 Lark 应用（open.larksuite.com），与飞书应用不互通。',
  requiredConfig: ['appId'] as SourceFieldKey[],
};

export const SOURCE_ADAPTERS: Record<SourceType, SourceAdapter> = {
  github: {
    label: 'GitHub',
    description: '读取仓库指定分支与路径下的文本文件',
    icon: Code,
    credential: {
      key: 'token',
      label: 'Access Token',
      description: '需要 Contents 只读权限；私有仓库还需 Metadata 只读。',
    },
    fields: [f('baseUrl', 'API 地址', { placeholder: 'https://api.github.com', required: false })],
    rangeKinds: ['github_repo'],
    buildConfig: ({ fields, syncDeletions }, normalized) => ({
      ...(fields.baseUrl.trim() ? { baseUrl: fields.baseUrl.trim() } : {}),
      projectId: normalized[0]?.externalId ?? '',
      syncDeletions,
    }),
  },
  gitlab: {
    label: 'GitLab',
    description: '读取项目指定分支与路径下的文本文件',
    icon: GitFork,
    credential: { key: 'token', label: 'Access Token' },
    fields: [
      f('baseUrl', '实例 URL', { placeholder: 'https://gitlab.example.com', required: true }),
    ],
    rangeKinds: ['gitlab_project'],
    buildConfig: ({ fields, ranges, syncDeletions }, normalized) => ({
      ...(fields.baseUrl.trim() ? { baseUrl: fields.baseUrl.trim() } : {}),
      projectId: normalized[0]?.externalId ?? '',
      ref: ranges.find((r) => r.ref)?.ref?.trim() ?? '',
      syncDeletions,
    }),
  },
  feishu_wiki: {
    ...feishuCommon,
    label: '飞书知识库',
    description: '同步知识空间或知识节点下的文档',
    icon: BookOpen,
    rangeKinds: ['wiki_space', 'wiki_node'],
  },
  feishu_drive: {
    ...feishuCommon,
    label: '飞书云盘',
    description: '同步云盘目录中的文件',
    icon: Cloud,
    rangeKinds: ['drive_folder'],
  },
  lark_wiki: {
    ...larkCommon,
    label: 'Lark 知识库',
    description: '使用 Lark 应用同步知识空间或知识节点',
    icon: BookOpen,
    rangeKinds: ['wiki_space', 'wiki_node'],
  },
  lark_drive: {
    ...larkCommon,
    label: 'Lark 云盘',
    description: '使用 Lark 应用同步云盘目录中的文件',
    icon: Cloud,
    rangeKinds: ['drive_folder'],
  },
  notion: {
    label: 'Notion',
    description: '同步页面、数据库与数据源',
    icon: NotebookText,
    credential: { key: 'apiKey', label: 'Integration Token' },
    note: '连接需有读取权限，目标页面或数据库已共享给该连接。',
    rangeKinds: ['notion_page', 'notion_database', 'notion_data_source'],
  },
  confluence: {
    label: 'Confluence',
    description: '同步空间或页面及附件',
    icon: BookMarked,
    hasAuthMode: true,
    credential: (m) =>
      m === 'dc_pat'
        ? { key: 'pat', label: 'Personal Access Token' }
        : { key: 'apiToken', label: 'API Token' },
    fields: [
      f('baseUrl', '站点 URL', { identity: true, placeholder: 'https://example.atlassian.net' }),
      f('email', 'Email', {
        identity: true,
        required: (m) => m !== 'dc_pat',
        visible: (m) => m !== 'dc_pat',
      }),
      f('cloudId', 'Cloud ID', {
        identity: true,
        required: (m) => m === 'cloud_scoped',
        visible: (m) => m === 'cloud_scoped',
      }),
    ],
    note: 'Cloud 使用 Email + API Token；Data Center 使用 PAT。认证模式与站点在创建后不可修改。',
    rangeKinds: ['confluence_space', 'confluence_page'],
    buildConfig: ({ fields, authMode, syncDeletions }) => ({
      authMode,
      baseUrl: fields.baseUrl.trim(),
      ...(authMode === 'dc_pat' ? {} : { email: fields.email.trim() }),
      ...(authMode === 'cloud_scoped' ? { cloudId: fields.cloudId.trim() } : {}),
      syncDeletions,
    }),
  },
  yuque: {
    label: '语雀',
    description: '同步知识库文档',
    icon: Feather,
    credential: { key: 'apiToken', label: 'Token', description: 'Token 权益以语雀账号为准。' },
    note: '知识库 ID 为语雀的数字 ID，不是 namespace 或 slug。',
    rangeKinds: ['yuque_repo'],
  },
  dingtalk: {
    label: '钉钉',
    description: '同步知识空间或节点文档',
    icon: MessageSquare,
    credential: { key: 'clientSecret', label: 'Client Secret' },
    fields: [
      f('clientId', 'Client ID', { identity: true }),
      f('operatorUnionId', '操作者 Union ID', { identity: true }),
    ],
    rangeKinds: ['dingtalk_workspace', 'dingtalk_node'],
    requiredConfig: ['clientId', 'operatorUnionId'],
  },
  ima: {
    label: 'IMA',
    description: '同步指定知识库的媒体与笔记',
    icon: LibraryBig,
    credential: { key: 'apiKey', label: 'API Key' },
    fields: [f('clientId', 'Client ID', { identity: true })],
    note: '笔记仅作者可读；部分媒体不提供原文下载。',
    rangeKinds: ['ima_kb'],
    requiredConfig: ['clientId'],
  },
  seafile: {
    label: 'Seafile',
    description: '同步 Seafile 11+ 库内目录文件',
    icon: FolderArchive,
    credential: { key: 'apiToken', label: 'API Token' },
    fields: [
      f('baseUrl', '实例 URL', { identity: true, placeholder: 'https://seafile.example.com' }),
    ],
    note: '适用于 Seafile 11+，使用 Bearer API Token。',
    rangeKinds: ['seafile_repo'],
    requiredConfig: ['baseUrl'],
  },
  nextcloud: {
    label: 'Nextcloud',
    description: '同步账号目录文件',
    icon: Cloud,
    credential: { key: 'appPassword', label: 'App 密码' },
    fields: [
      f('baseUrl', '实例 URL', { identity: true, placeholder: 'https://cloud.example.com' }),
      f('username', '用户名', { identity: true }),
    ],
    note: '使用账号的应用密码，不读取网页登录 Cookie。',
    rangeKinds: ['nextcloud_path'],
    requiredConfig: ['baseUrl', 'username'],
  },
  feed: {
    label: 'RSS',
    description: '抓取 Feed 最近窗口内的条目',
    icon: Rss,
    credential: null,
    syncDeletions: false,
    rangeKinds: ['feed'],
    buildConfig: () => ({}),
  },
};

export function buildSourceConfig(
  values: SourceFormValues,
  normalized: Array<ReturnType<typeof toRangeInput>>,
): Record<string, unknown> {
  const adapter = SOURCE_ADAPTERS[values.type];
  if (adapter.buildConfig) return adapter.buildConfig(values, normalized);
  const out: Record<string, unknown> = { syncDeletions: values.syncDeletions };
  for (const key of adapter.requiredConfig ?? []) out[key] = values.fields[key].trim();
  for (const key of adapter.optionalConfig ?? []) {
    const val = values.fields[key].trim();
    if (val) out[key] = val;
  }
  return out;
}

export const SOURCE_TYPES = Object.keys(SOURCE_ADAPTERS) as SourceType[];

const UNKNOWN_PROVIDER = {
  label: '未知来源',
  description: '当前界面不支持这个来源类型',
  icon: CircleHelp,
};

export const getSourceProvider = (type: SourceType) => SOURCE_ADAPTERS[type] ?? UNKNOWN_PROVIDER;

export const authModeOptions: Array<{ value: AuthMode; label: string }> = [
  { value: 'cloud_basic', label: 'Cloud Basic' },
  { value: 'cloud_scoped', label: 'Cloud Scoped' },
  { value: 'dc_pat', label: 'Data Center PAT' },
];

export const isAuthMode = (v: unknown): v is AuthMode =>
  v === 'cloud_basic' || v === 'cloud_scoped' || v === 'dc_pat';

export const FIELD_KEYS: SourceFieldKey[] = [
  'appId',
  'baseUrl',
  'email',
  'cloudId',
  'username',
  'operatorUnionId',
  'clientId',
];

export const emptySourceFields = Object.fromEntries(
  FIELD_KEYS.map((k) => [k, '']),
) as SourceFieldState;

export const resolveCredential = (type: SourceType, authMode: AuthMode): CredentialSpec | null => {
  const c = SOURCE_ADAPTERS[type]?.credential ?? null;
  return typeof c === 'function' ? c(authMode) : c;
};

export const visibleAdapterFields = (type: SourceType, authMode: AuthMode): SourceFieldSpec[] =>
  (SOURCE_ADAPTERS[type]?.fields ?? []).filter(
    (s) => s.visible === undefined || s.visible(authMode),
  );

export const sourceFieldRequired = (spec: SourceFieldSpec, authMode: AuthMode) =>
  typeof spec.required === 'function' ? spec.required(authMode) : (spec.required ?? true);

export const sourceFieldId = (key: SourceFieldKey) =>
  `source-${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;

export function sourceTargetSummary(source: KnowledgeSource): string {
  const summary = source.ranges
    .map((r) => {
      const kind = r.kind as RangeKind;
      if (kind === 'github_repo') return `${r.externalId}@${r.ref ?? '默认分支'}`;
      if (kind === 'gitlab_project') return r.ref ? `${r.externalId}@${r.ref}` : r.externalId;
      if (kind === 'seafile_repo') return `${r.externalId}:${r.paths.join(', ') || '/'}`;
      return `${rangeKindLabel[kind]} ${r.externalId}`;
    })
    .join(' · ');
  return source.syncCron ? `${summary} · cron ${source.syncCron}` : summary;
}
