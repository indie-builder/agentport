import {
  type KnowledgeSourceInput,
  knowledgeSourceConfigTypeSchema,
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
import type { KnowledgeSource } from '../../../lib/api.js';

export type RangeKind = KnowledgeSourceInput['ranges'][number]['kind'];
export type RangeDraft = Omit<KnowledgeSourceInput['ranges'][number], 'kind'> & {
  clientId: string;
  kind: RangeKind;
};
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

export const RANGE_META: Record<RangeKind, { label: string; external: string }> = {
  wiki_space: { label: '知识空间', external: '空间 ID' },
  wiki_node: { label: '知识节点', external: '节点 Token' },
  drive_folder: { label: '云盘目录', external: '目录 Token' },
  gitlab_project: { label: 'GitLab 项目', external: 'Project ID' },
  github_repo: { label: '仓库', external: '仓库' },
  feed: { label: 'Feed', external: 'Feed 地址' },
  notion_page: { label: '页面', external: '页面 UUID' },
  notion_database: { label: '数据库', external: '数据库 UUID' },
  notion_data_source: { label: '数据源', external: '数据源 UUID' },
  confluence_space: { label: '空间', external: '空间 ID' },
  confluence_page: { label: '页面', external: '页面 ID' },
  yuque_repo: { label: '知识库', external: '知识库 ID' },
  dingtalk_workspace: { label: '知识空间', external: '知识空间 ID' },
  dingtalk_node: { label: '节点', external: '节点 ID' },
  ima_kb: { label: '知识库', external: '知识库 ID' },
  seafile_repo: { label: '知识库', external: '库 ID' },
  nextcloud_path: { label: '目录', external: '目录路径' },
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
    buildConfig: ({ fields, syncDeletions }, norm) => ({
      ...(fields.baseUrl.trim() ? { baseUrl: fields.baseUrl.trim() } : {}),
      projectId: norm[0]?.externalId ?? '',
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
    buildConfig: ({ fields, ranges, syncDeletions }, norm) => ({
      ...(fields.baseUrl.trim() ? { baseUrl: fields.baseUrl.trim() } : {}),
      projectId: norm[0]?.externalId ?? '',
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
  for (const k of adapter.requiredConfig ?? []) out[k] = values.fields[k].trim();
  for (const k of adapter.optionalConfig ?? []) {
    const val = values.fields[k].trim();
    if (val) out[k] = val;
  }
  return out;
}

export const SOURCE_TYPES = Object.keys(SOURCE_ADAPTERS) as SourceType[];
export const getSourceProvider = (type: SourceType) =>
  SOURCE_ADAPTERS[type] ?? {
    label: '未知来源',
    description: '当前界面不支持这个来源类型',
    icon: CircleHelp,
  };

export const authModeOptions: Array<{ value: AuthMode; label: string }> = [
  { value: 'cloud_basic', label: 'Cloud Basic' },
  { value: 'cloud_scoped', label: 'Cloud Scoped' },
  { value: 'dc_pat', label: 'Data Center PAT' },
];
export const isAuthMode = (v: unknown): v is AuthMode =>
  v === 'cloud_basic' || v === 'cloud_scoped' || v === 'dc_pat';
const FIELD_KEYS: SourceFieldKey[] = [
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
  `source-${key.replace(/[A-Z]/g, (l) => `-${l.toLowerCase()}`)}`;

export function sourceTargetSummary(source: KnowledgeSource): string {
  const summary = source.ranges
    .map((r) => {
      const kind = r.kind as RangeKind;
      if (kind === 'github_repo') return `${r.externalId}@${r.ref ?? '默认分支'}`;
      if (kind === 'gitlab_project') return r.ref ? `${r.externalId}@${r.ref}` : r.externalId;
      if (kind === 'seafile_repo') return `${r.externalId}:${r.paths.join(', ') || '/'}`;
      return `${RANGE_META[kind].label} ${r.externalId}`;
    })
    .join(' · ');
  return source.syncCron ? `${summary} · cron ${source.syncCron}` : summary;
}

function seafilePathIssue(paths: string[]): string | null {
  if (paths.some((p) => p.trim() === '/')) return null;
  if (paths.length === 0 || paths.some((p) => p.trim().replace(/^\/+|\/+$/g, '') === ''))
    return '每个 Seafile 范围都需要目录根；全库请填 /';
  if (paths.some((p) => /[\\\0]/.test(p) || p.split('/').some((seg) => seg === '..')))
    return 'Seafile 路径不能包含反斜杠或 ..';
  return null;
}

export const newRangeDraft = (kind: RangeKind): RangeDraft => ({
  clientId: crypto.randomUUID(),
  kind,
  externalId: '',
  ref: null,
  paths: kind === 'seafile_repo' ? ['/'] : [],
  enabled: true,
});

const str = z.string();
const sourceFormBaseSchema = z.object({
  type: knowledgeSourceConfigTypeSchema,
  name: str,
  secret: str,
  fields: z.object({
    appId: str,
    baseUrl: str,
    email: str,
    cloudId: str,
    username: str,
    operatorUnionId: str,
    clientId: str,
  }),
  authMode: z.enum(['cloud_basic', 'cloud_scoped', 'dc_pat']),
  cron: str,
  syncDeletions: z.boolean(),
  status: knowledgeSourceStatusSchema,
  ranges: z.array(
    z.object({
      clientId: str,
      kind: knowledgeSourceRangeKindSchema,
      externalId: str,
      ref: str.nullable(),
      paths: z.array(str),
      enabled: z.boolean(),
    }),
  ),
});

export function createSourceFormSchema(editing: boolean, hasExistingSecret: boolean) {
  return sourceFormBaseSchema.superRefine((values, ctx) => {
    const add = (path: Array<string | number>, message: string) =>
      ctx.addIssue({ code: 'custom', path, message });
    if (values.name.trim() === '') add(['name'], '请填写来源名称');
    const cred = resolveCredential(values.type, values.authMode);
    if (cred !== null && !(editing && hasExistingSecret) && values.secret === '')
      add(['secret'], `请填写 ${cred.label}`);
    for (const spec of visibleAdapterFields(values.type, values.authMode)) {
      if (sourceFieldRequired(spec, values.authMode) && values.fields[spec.key].trim() === '')
        add(['fields', spec.key], `请填写 ${spec.label}`);
    }
    let rootMsg: string | null = values.ranges.length === 0 ? '至少需要一个范围' : null;
    values.ranges.forEach((r, i) => {
      const ext = r.externalId.trim();
      if (ext === '') {
        add(['ranges', i, 'externalId'], `请填写${RANGE_META[r.kind].external}`);
        rootMsg ??= '每个范围都需要外部 ID';
      }
      // GitLab 的来源级 config.ref 由范围回填；空 ref 会静默改到默认分支。
      if (values.type === 'gitlab' && !r.ref?.trim()) {
        add(['ranges', i, 'ref'], '请填写 Ref');
        rootMsg ??= '每个 GitLab 范围都需要 Ref';
      }
      if (values.type === 'seafile') {
        const err = seafilePathIssue(r.paths);
        if (err) {
          add(['ranges', i, 'paths'], err);
          rootMsg ??= err;
        }
      }
    });
    rootMsg ??=
      values.type === 'yuque' && values.ranges.some((r) => !/^[1-9]\d*$/.test(r.externalId.trim()))
        ? '语雀知识库 ID 需为正整数'
        : values.type === 'nextcloud' &&
            values.ranges.some((r) => !r.externalId.trim().startsWith('/'))
          ? 'Nextcloud 目录路径需以 / 开头'
          : !values.ranges.some((r) => r.enabled)
            ? '至少需要一个启用的范围'
            : null;
    if (rootMsg) add(['ranges', 'root'], rootMsg);
  });
}

export function createInitialSourceValues(source: KnowledgeSource | undefined): SourceFormValues {
  const fields = Object.fromEntries(
    FIELD_KEYS.map((k) => [k, typeof source?.config[k] === 'string' ? source.config[k] : '']),
  ) as SourceFieldState;
  return {
    type: source ? source.type : 'feishu_wiki',
    name: source?.name ?? '',
    secret: '',
    fields,
    authMode: isAuthMode(source?.config.authMode) ? source.config.authMode : 'cloud_basic',
    cron: source?.syncCron ?? '',
    syncDeletions: source?.config.syncDeletions === true,
    status: source?.status ?? 'active',
    ranges: source
      ? source.ranges.map(({ id, ...r }) => ({
          ...r,
          clientId: id,
          paths: r.kind === 'seafile_repo' && r.paths.length === 0 ? ['/'] : r.paths,
        }))
      : [newRangeDraft(SOURCE_ADAPTERS.feishu_wiki.rangeKinds[0] as RangeKind)],
  };
}
