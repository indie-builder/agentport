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

export type SourceType = KnowledgeSourceInput['type'];
export type RangeKind = KnowledgeSourceInput['ranges'][number]['kind'];
export type AuthMode = 'cloud_basic' | 'cloud_scoped' | 'dc_pat';
export type FieldKey =
  | 'appId'
  | 'baseUrl'
  | 'email'
  | 'cloudId'
  | 'username'
  | 'operatorUnionId'
  | 'clientId';
type CredKey =
  | 'token'
  | 'appSecret'
  | 'apiKey'
  | 'apiToken'
  | 'pat'
  | 'clientSecret'
  | 'appPassword';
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
  cred?:
    | { key: CredKey; label: string; desc?: string }
    | ((m: AuthMode) => { key: CredKey; label: string; desc?: string });
  fields?: FieldSpec[];
  note?: string;
};

const FEISHU_FIELDS: FieldSpec[] = [
  { key: 'appId', label: 'App ID' },
  {
    key: 'baseUrl',
    label: 'Base URL',
    required: false,
    placeholder: '留空使用官方地址',
    colSpan2: true,
  },
];
const LARK_NOTE = '使用 Lark 应用（open.larksuite.com），与飞书应用不互通。';

export const CONNECTORS: Record<SourceType, ConnectorSpec> = {
  github: {
    label: 'GitHub',
    description: '读取仓库指定分支与路径下的文本文件',
    icon: Code,
    ranges: ['github_repo'],
    cred: {
      key: 'token',
      label: 'Access Token',
      desc: '需要 Contents 只读权限；私有仓库还需 Metadata 只读。',
    },
    fields: [
      { key: 'baseUrl', label: 'API 地址', required: false, placeholder: 'https://api.github.com' },
    ],
  },
  gitlab: {
    label: 'GitLab',
    description: '读取项目指定分支与路径下的文本文件',
    icon: GitFork,
    ranges: ['gitlab_project'],
    cred: { key: 'token', label: 'Access Token' },
    fields: [{ key: 'baseUrl', label: '实例 URL', placeholder: 'https://gitlab.example.com' }],
  },
  feishu_wiki: {
    label: '飞书知识库',
    description: '同步知识空间或知识节点下的文档',
    icon: BookOpen,
    ranges: ['wiki_space', 'wiki_node'],
    cred: { key: 'appSecret', label: 'App Secret' },
    fields: FEISHU_FIELDS,
  },
  feishu_drive: {
    label: '飞书云盘',
    description: '同步云盘目录中的文件',
    icon: Cloud,
    ranges: ['drive_folder'],
    cred: { key: 'appSecret', label: 'App Secret' },
    fields: FEISHU_FIELDS,
  },
  lark_wiki: {
    label: 'Lark 知识库',
    description: '使用 Lark 应用同步知识空间或知识节点',
    icon: BookOpen,
    ranges: ['wiki_space', 'wiki_node'],
    cred: { key: 'appSecret', label: 'App Secret' },
    fields: [{ key: 'appId', label: 'App ID', identity: true }],
    note: LARK_NOTE,
  },
  lark_drive: {
    label: 'Lark 云盘',
    description: '使用 Lark 应用同步云盘目录中的文件',
    icon: Cloud,
    ranges: ['drive_folder'],
    cred: { key: 'appSecret', label: 'App Secret' },
    fields: [{ key: 'appId', label: 'App ID', identity: true }],
    note: LARK_NOTE,
  },
  notion: {
    label: 'Notion',
    description: '同步页面、数据库与数据源',
    icon: NotebookText,
    ranges: ['notion_page', 'notion_database', 'notion_data_source'],
    cred: { key: 'apiKey', label: 'Integration Token' },
    note: '连接需有读取权限，目标页面或数据库已共享给该连接。',
  },
  confluence: {
    label: 'Confluence',
    description: '同步空间或页面及附件',
    icon: BookMarked,
    ranges: ['confluence_space', 'confluence_page'],
    cred: (m) =>
      m === 'dc_pat'
        ? { key: 'pat', label: 'Personal Access Token' }
        : { key: 'apiToken', label: 'API Token' },
    fields: [
      {
        key: 'baseUrl',
        label: '站点 URL',
        identity: true,
        placeholder: 'https://example.atlassian.net',
      },
      {
        key: 'email',
        label: 'Email',
        identity: true,
        required: (m) => m !== 'dc_pat',
        visible: (m) => m !== 'dc_pat',
      },
      {
        key: 'cloudId',
        label: 'Cloud ID',
        identity: true,
        required: (m) => m === 'cloud_scoped',
        visible: (m) => m === 'cloud_scoped',
      },
    ],
    note: 'Cloud 使用 Email + API Token；Data Center 使用 PAT。认证模式与站点在创建后不可修改。',
  },
  yuque: {
    label: '语雀',
    description: '同步知识库文档',
    icon: Feather,
    ranges: ['yuque_repo'],
    cred: { key: 'apiToken', label: 'Token', desc: 'Token 权益以语雀账号为准。' },
    note: '知识库 ID 为语雀的数字 ID，不是 namespace 或 slug。',
  },
  dingtalk: {
    label: '钉钉',
    description: '同步知识空间或节点文档',
    icon: MessageSquare,
    ranges: ['dingtalk_workspace', 'dingtalk_node'],
    cred: { key: 'clientSecret', label: 'Client Secret' },
    fields: [
      { key: 'clientId', label: 'Client ID', identity: true },
      { key: 'operatorUnionId', label: '操作者 Union ID', identity: true },
    ],
  },
  ima: {
    label: 'IMA',
    description: '同步指定知识库的媒体与笔记',
    icon: LibraryBig,
    ranges: ['ima_kb'],
    cred: { key: 'apiKey', label: 'API Key' },
    fields: [{ key: 'clientId', label: 'Client ID', identity: true }],
    note: '笔记仅作者可读；部分媒体不提供原文下载。',
  },
  seafile: {
    label: 'Seafile',
    description: '同步 Seafile 11+ 库内目录文件',
    icon: FolderArchive,
    ranges: ['seafile_repo'],
    cred: { key: 'apiToken', label: 'API Token' },
    fields: [
      {
        key: 'baseUrl',
        label: '实例 URL',
        identity: true,
        placeholder: 'https://seafile.example.com',
      },
    ],
    note: '适用于 Seafile 11+，使用 Bearer API Token。',
  },
  nextcloud: {
    label: 'Nextcloud',
    description: '同步账号目录文件',
    icon: Cloud,
    ranges: ['nextcloud_path'],
    cred: { key: 'appPassword', label: 'App 密码' },
    fields: [
      {
        key: 'baseUrl',
        label: '实例 URL',
        identity: true,
        placeholder: 'https://cloud.example.com',
      },
      { key: 'username', label: '用户名', identity: true },
    ],
    note: '使用账号的应用密码，不读取网页登录 Cookie。',
  },
  feed: { label: 'RSS', description: '抓取 Feed 最近窗口内的条目', icon: Rss, ranges: ['feed'] },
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
};

export const provOf = (t: SourceType) =>
  CONNECTORS[t] ?? {
    label: '未知来源',
    description: '当前界面不支持这个来源类型',
    icon: CircleHelp,
    ranges: ['feed'] as RangeKind[],
  };

export function sourceSummary(s: KnowledgeSource) {
  const txt = s.ranges
    .map((r) => {
      const k = r.kind as RangeKind;
      return k === 'github_repo'
        ? `${r.externalId}@${r.ref ?? '默认分支'}`
        : k === 'gitlab_project'
          ? r.ref
            ? `${r.externalId}@${r.ref}`
            : r.externalId
          : k === 'seafile_repo'
            ? `${r.externalId}:${r.paths.join(', ') || '/'}`
            : `${RANGE_META[k][0]} ${r.externalId}`;
    })
    .join(' · ');
  return s.syncCron ? `${txt} · cron ${s.syncCron}` : txt;
}
