import type { schema } from '@agentport/db';
import { knowledgeSourceRangeExternalIdMax } from '@agentport/shared';

type SourceType = (typeof schema.knowledgeSources.$inferSelect)['type'];
type ConfigIssueRange = {
  kind: string;
  externalId: string;
  ref: string | null;
  paths: string[];
  enabled: boolean;
};

const GITHUB_OWNER = /^[A-Za-z0-9-]+$/;
const GITHUB_REPO = /^[A-Za-z0-9._-]+$/;
const SAFE_TOKEN = /^[A-Za-z0-9._-]+$/;
const UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
const POSITIVE_ID = /^[1-9][0-9]*$/;
const ENCODED_PATH_BREAK = /%(25)*(2f|5c|00)/i;
const BASE_URL_INVALID_MESSAGE = 'config.baseUrl 不是合法 URL';

const missingCredential = (key: string) => `缺少凭证 ${key}`;
const missingConfig = (key: string) => `缺少 config.${key}`;
const textOf = (config: Record<string, unknown>, key: string) =>
  typeof config[key] === 'string' ? config[key].trim() : '';

function validUrl(raw: string): boolean {
  try {
    new URL(raw);
    return true;
  } catch {
    return false;
  }
}

function safeRelativePath(value: string): boolean {
  if (!value || value.startsWith('/') || value.endsWith('/')) return false;
  if (/[\\\0?#]/.test(value) || ENCODED_PATH_BREAK.test(value)) return false;
  return value.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

function siteUrlIssue(value: unknown): string | null {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return missingConfig('baseUrl');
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
  validateRange?: (range: ConfigIssueRange) => string | null;
  validateCustom?: (
    config: Record<string, unknown>,
    secrets: Record<string, string> | null,
  ) => string[];
};

const larkTokenCheck = (r: ConfigIssueRange) =>
  SAFE_TOKEN.test(r.externalId) ? null : `范围 ${r.externalId} 不是合法的 Lark token`;

export const SOURCE_SPECS: Partial<Record<SourceType, SourceSpec>> = {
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
      return rest.length > 0 ||
        !owner ||
        !repoName ||
        !GITHUB_OWNER.test(owner) ||
        !GITHUB_REPO.test(repoName) ||
        repoName === '.' ||
        repoName === '..'
        ? `范围 ${r.externalId} 需为 owner/repo（owner 仅字母、数字、连字符，repo 不能是 . 或 ..）`
        : null;
    },
  },
  lark_wiki: {
    requiredConfig: ['appId'],
    requiredSecret: 'appSecret',
    identityFields: ['appId'],
    rangeKinds: ['wiki_space', 'wiki_node'],
    validateRange: larkTokenCheck,
  },
  lark_drive: {
    requiredConfig: ['appId'],
    requiredSecret: 'appSecret',
    identityFields: ['appId'],
    rangeKinds: ['drive_folder'],
    validateRange: larkTokenCheck,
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
    validateCustom: (config, secrets) => {
      const issues: string[] = [];
      const mode = textOf(config, 'authMode');
      if (mode !== 'cloud_basic' && mode !== 'cloud_scoped' && mode !== 'dc_pat') {
        issues.push('config.authMode 必须是 cloud_basic、cloud_scoped 或 dc_pat');
      }
      if (mode === 'cloud_basic' || mode === 'cloud_scoped') {
        if (!textOf(config, 'email')) issues.push(missingConfig('email'));
        if (!secrets?.apiToken) issues.push(missingCredential('apiToken'));
        if (secrets?.pat) issues.push('凭证 pat 仅用于 dc_pat 模式');
        if (mode === 'cloud_scoped' && !textOf(config, 'cloudId'))
          issues.push(missingConfig('cloudId'));
      } else if (mode === 'dc_pat') {
        if (!secrets?.pat) issues.push(missingCredential('pat'));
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
      r.externalId === '/' ||
      (r.externalId.startsWith('/') && safeRelativePath(r.externalId.slice(1)))
        ? null
        : `范围 ${r.externalId} 必须是账号根目录下的绝对路径`,
  },
};

export function configIssues(
  type: SourceType,
  config: Record<string, unknown>,
  secrets: Record<string, string> | null,
  ranges: ConfigIssueRange[],
): string[] {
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
          if (!safeRelativePath(p))
            issues.push(`范围 ${r.externalId} 的目录 ${p} 必须是库内相对路径`);
      } else if (r.paths.length > 0) issues.push(`范围 ${r.externalId} 不支持 paths`);
      if (r.enabled && !spec.rangeKinds.includes(r.kind))
        issues.push(
          `范围 ${r.externalId} 的类型必须属于 ${spec.rangeKinds.join('、')}（当前 ${r.kind}）`,
        );
    }
  }
  for (const key of spec.requiredConfig ?? [])
    if (!textOf(config, key)) issues.push(missingConfig(key));
  if (spec.requiredSecret && !secrets?.[spec.requiredSecret])
    issues.push(missingCredential(spec.requiredSecret));
  if (spec.baseUrl === 'site') {
    const issue = siteUrlIssue(config.baseUrl);
    if (issue) issues.push(issue);
  } else if (
    (spec.baseUrl === 'required' || (spec.baseUrl === 'optional' && textOf(config, 'baseUrl'))) &&
    !validUrl(textOf(config, 'baseUrl'))
  ) {
    issues.push(BASE_URL_INVALID_MESSAGE);
  }
  if (spec.validateCustom) issues.push(...spec.validateCustom(config, secrets));
  if (spec.validateRange) {
    for (const r of ranges) {
      if (!r.enabled) continue;
      const issue = spec.validateRange(r);
      if (issue) issues.push(issue);
    }
  }
  return issues;
}
