import type { SourceLanguage } from '../../components/source-editor-props.js';

export const DATA_DOMAIN_TABS = [
  { id: 'modeling', label: '建模与补全' },
  { id: 'sql', label: 'SQL 演练' },
  { id: 'approvals', label: '审批与日志' },
  { id: 'versions', label: '版本与权限' },
] as const;

export type DataDomainTab = (typeof DATA_DOMAIN_TABS)[number]['id'];

export function resolveDataDomainTab(search: {
  tab?: DataDomainTab | undefined;
  approvalStatus?: string | undefined;
  queryStatus?: string | undefined;
  run?: string | undefined;
}): DataDomainTab {
  if (search.tab) return search.tab;
  if (search.approvalStatus || search.queryStatus || search.run) return 'approvals';
  return 'modeling';
}

export function sourceLanguageForPath(path: string): SourceLanguage {
  const lower = path.toLowerCase();
  if (lower.endsWith('.json')) return 'json';
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'markdown';
  return 'text';
}
