import type {
  ContentPolicyAction,
  ContentPolicyDirection,
  ContentPolicyMatchType,
  PolicyApprovalStatus,
  PolicySourceKind,
  ViolationCase,
  ViolationCaseStatus,
  ViolationSeverity,
} from '@agentport/shared';
import type { StatusMapEntry } from '../../components/list-scaffold.js';

export const DIRECTION_LABEL: Record<ContentPolicyDirection, string> = {
  inbound: '入站',
  outbound: '出站',
};

export const ACTION_LABEL: Record<ContentPolicyAction, string> = {
  block: '拦截',
  redact: '脱敏',
  require_approval: '人工审批',
};

export const MATCH_LABEL: Record<ContentPolicyMatchType, string> = {
  keyword: '关键词',
  regex: '正则',
  secret: '密钥',
  pii: 'PII',
};

export const SOURCE_LABEL: Record<PolicySourceKind, string> = {
  run_prompt: '运行输入',
  channel_message: '频道消息',
  model_request: '模型请求',
  assistant_output: '助手输出',
};

export const APPROVAL_STATUS_LABEL: Record<PolicyApprovalStatus, string> = {
  pending: '待审批',
  approved: '已批准',
  rejected: '已拒绝',
  expired: '已过期',
};

export const VIOLATION_STATUS_LABEL: Record<ViolationCaseStatus, string> = {
  open: '待处理',
  investigating: '调查中',
  resolved: '已解决',
  dismissed: '已忽略',
};

export const SUBJECT_LABEL: Record<ViolationCase['subjectKind'], string> = {
  user: '用户',
  agent: '专家',
  channel: '频道',
};

export const TABS = [
  { value: 'policies', label: '策略' },
  { value: 'approvals', label: '外发审批' },
  { value: 'events', label: '事件' },
  { value: 'violations', label: '违规处置' },
] as const;

const toOptions = (record: Record<string, string>) =>
  Object.entries(record).map(([value, label]) => ({ value, label }));

export const DIRECTION_OPTIONS = toOptions(DIRECTION_LABEL);
export const ACTION_OPTIONS = toOptions(ACTION_LABEL);
export const OUTBOUND_ACTION_OPTIONS = ACTION_OPTIONS.filter(
  ({ value }) => value !== 'require_approval',
);
export const MATCH_OPTIONS = toOptions(MATCH_LABEL);
export const APPROVAL_STATUS_OPTIONS = toOptions(APPROVAL_STATUS_LABEL);
export const EVENT_ACTION_OPTIONS = [{ value: 'all', label: '全部动作' }, ...ACTION_OPTIONS];
export const EVENT_SOURCE_OPTIONS = [
  { value: 'all', label: '全部来源' },
  ...toOptions(SOURCE_LABEL),
];
export const VIOLATION_STATUS_OPTIONS = [
  { value: 'all', label: '全部状态' },
  ...toOptions(VIOLATION_STATUS_LABEL),
];
export const VIOLATION_STATUS_ITEMS = toOptions(VIOLATION_STATUS_LABEL);

export const POLICY_ACTION_MAP: Record<ContentPolicyAction, StatusMapEntry> = {
  block: { label: '拦截', tone: 'danger' },
  redact: { label: '脱敏', tone: 'default' },
  require_approval: { label: '人工审批', tone: 'warn' },
};

export const POLICY_ENABLED_MAP: Record<'on' | 'off', StatusMapEntry> = {
  on: { label: '启用', tone: 'success' },
  off: { label: '停用', tone: 'default' },
};

export const APPROVAL_STATUS_MAP: Record<PolicyApprovalStatus, StatusMapEntry> = {
  pending: { label: '待审批', tone: 'warn' },
  approved: { label: '已批准', tone: 'success' },
  rejected: { label: '已拒绝', tone: 'danger' },
  expired: { label: '已过期', tone: 'default' },
};

export const SEVERITY_MAP: Record<ViolationSeverity, StatusMapEntry> = {
  low: { label: '低', tone: 'default' },
  medium: { label: '中', tone: 'warn' },
  high: { label: '高', tone: 'danger' },
};

export const VIOLATION_STATUS_MAP: Record<ViolationCaseStatus, StatusMapEntry> = {
  open: { label: '待处理', tone: 'warn' },
  investigating: { label: '调查中', tone: 'brand' },
  resolved: { label: '已解决', tone: 'success' },
  dismissed: { label: '已忽略', tone: 'default' },
};
