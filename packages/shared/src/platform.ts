import { accountNameSchema, businessIdSchema, passwordSchema, resourceKindSchema, usernameSchema } from './access.js';
import { apiToolApprovalModeSchema, NATIVE_PLUGINS_QUEUE, RUNTIME_ENVIRONMENT_BUILDS_QUEUE } from './agent.js';
import { cronSchema, runErrorKindSchema, runStatusSchema, userEnvVarKeySchema } from './base.js';
import { channelRoleSchema } from './channels.js';
import { SANDBOX_PROBES_QUEUE, SCHEDULE_TRIGGERS_QUEUE } from './chat.js';
import {
  DATA_DOMAIN_BUILDS_QUEUE,
  DATA_DOMAIN_ENRICHMENTS_QUEUE,
  KNOWLEDGE_JOBS_QUEUE,
  KNOWLEDGE_SYNC_TRIGGERS_QUEUE,
  knowledgeRetrievalDefaultsSchema,
} from './knowledge.js';
import { EVAL_RUNS_QUEUE, RUNS_QUEUE } from './run-stream.js';
import { arr, b, du, E, F, type Inf, obj, patchOf, posInt, s, T, tr, TS } from './z.js';

export const governanceIdentitySchema = T('name,accountActive:b', { businessId: businessIdSchema });
export type GovernanceIdentity = Inf<typeof governanceIdentitySchema>;
export const departmentSchema = T('id,createdAt,updatedAt,name', {
  members: arr(governanceIdentitySchema.extend({ isManager: b })),
});
export type Department = Inf<typeof departmentSchema>;
export const departmentInputSchema = TS('name:tne:128');
export type DepartmentInput = Inf<typeof departmentInputSchema>;
export const departmentMembersInputSchema = TS('', {
  members: arr(TS('isManager:b', { businessId: businessIdSchema })),
});
export type DepartmentMembersInput = Inf<typeof departmentMembersInputSchema>;

export const budgetScopeKindSchema = E('user,department,agent,knowledge_base,data_domain');
export type BudgetScopeKind = Inf<typeof budgetScopeKindSchema>;
export const budgetMetricSchema = E('cost_usd_month,documents,queries_month');
export type BudgetMetric = Inf<typeof budgetMetricSchema>;
export const budgetInputSchema = TS(
  'scopeId:ne,enabled:b1,limitValue:n0,alertRatio:nd:0..1=0.8,scopeKind:e:user|department|agent|knowledge_base|data_domain,metric:e:cost_usd_month|documents|queries_month',
);
export type BudgetInput = Inf<typeof budgetInputSchema>;
export const budgetStatusSchema = T(
  'id,scopeId,scopeName,limitValue:n,alertRatio:n,enabled:b,used:n,updatedAt,scopeKind:e:user|department|agent|knowledge_base|data_domain,metric:e:cost_usd_month|documents|queries_month',
);
export type BudgetStatus = Inf<typeof budgetStatusSchema>;
export const resourceGrantSchema = T('resourceId,name,accountActive:b,canUse:b,canManage:b', {
  resourceKind: resourceKindSchema,
  businessId: businessIdSchema,
});
export type ResourceGrant = Inf<typeof resourceGrantSchema>;
export const resourceGrantInputSchema = TS('resourceId:ne,canUse:b,canManage:b', {
  resourceKind: resourceKindSchema,
  businessId: businessIdSchema,
}).refine((v) => v.canUse || v.canManage, { message: '至少授予使用或管理权限' });
export type ResourceGrantInput = Inf<typeof resourceGrantInputSchema>;
export const governanceResourceSchema = T('id,name,ownerName:sn', {
  resourceKind: resourceKindSchema,
  ownerBusinessId: businessIdSchema.nullable(),
});
export type GovernanceResource = Inf<typeof governanceResourceSchema>;

const handoverItem = T('id,name');
export const handoverChecklistSchema = T('name,status:e:active|disabled|deleted', {
  businessId: businessIdSchema,
  counts: T(
    'agents:ni,knowledgeBases:ni,dataDomains:ni,skills:ni,servers:ni,plugins:ni,runtimeEnvironments:ni,schedules:ni',
  ),
  items: obj({
    ...F('agents,knowledgeBases,dataDomains,skills,servers,plugins,runtimeEnvironments', arr(handoverItem)),
    schedules: arr(T('id,name,agentName,agentId')),
  }),
  departments: arr(T('id,name,isManager:b')),
});
export type HandoverChecklist = Inf<typeof handoverChecklistSchema>;
export const handoverTransferInputSchema = TS('', { toBusinessId: businessIdSchema });
export const handoverTransferResultSchema = T('total:ni', {
  transferred: arr(
    T('resourceKind:e:agent|schedule|knowledge_base|data_domain|skill|server|plugin|runtime_environment,count:ni'),
  ),
});
export type HandoverTransferResult = Inf<typeof handoverTransferResultSchema>;

export const costGroupBySchema = E('user,department,model');
export type CostGroupBy = Inf<typeof costGroupBySchema>;
export const costSummarySchema = T('days:pi,since,groupBy:e:user|department|model', {
  groups: arr(T('key,label,runs:ni,costUsd:n,inputTokens:ni,outputTokens:ni')),
});
export type CostSummary = Inf<typeof costSummarySchema>;
export const alertSettingsSchema = T('updatedAt', {
  runFailures: T('enabled:b,threshold:pi,windowMinutes:pi'),
  ...F('queueFailed,queueWaiting', T('enabled:b,threshold:pi')),
});
export type AlertSettings = Inf<typeof alertSettingsSchema>;

export const contentPolicyDirectionSchema = E('inbound,outbound');
export type ContentPolicyDirection = Inf<typeof contentPolicyDirectionSchema>;
export const contentPolicyActionSchema = E('block,redact,require_approval');
export type ContentPolicyAction = Inf<typeof contentPolicyActionSchema>;
export const contentPolicyMatchTypeSchema = E('keyword,regex,secret,pii');
export type ContentPolicyMatchType = Inf<typeof contentPolicyMatchTypeSchema>;
export const contentPolicySchema = T(
  'id,createdAt,updatedAt,name,description,pattern,caseSensitive:b,agentId:sn,priority:i,enabled:b,version:i,direction:e:inbound|outbound,action:e:block|redact|require_approval,matchType:e:keyword|regex|secret|pii',
);
export type ContentPolicy = Inf<typeof contentPolicySchema>;
export const contentPolicyCreateSchema = T(
  'name:ne:120,description:d:500,pattern:ne:1000,caseSensitive:b0,agentId:sn0,enabled:b1,priority:id:0..10000=100,direction:e:inbound|outbound,action:e:block|redact|require_approval,matchType:e:keyword|regex|secret|pii',
);
export type ContentPolicyCreate = Inf<typeof contentPolicyCreateSchema>;
export const contentPolicyUpdateSchema = patchOf(contentPolicyCreateSchema);
export type ContentPolicyUpdate = Inf<typeof contentPolicyUpdateSchema>;

export const policySourceKindSchema = E('run_prompt,channel_message,model_request,assistant_output');
export type PolicySourceKind = Inf<typeof policySourceKindSchema>;
export const policyEventSchema = T(
  'id,policyId:sn,policyName,policyVersion:i,sourceId,runId:sn,channelId:sn,actor:sn,snippet,destination:sn,createdAt,direction:e:inbound|outbound,action:e:block|redact|require_approval,sourceKind:e:run_prompt|channel_message|model_request|assistant_output',
);
export const policyApprovalStatusSchema = E('pending,approved,rejected,expired');
export type PolicyApprovalStatus = Inf<typeof policyApprovalStatusSchema>;
export const policyApprovalSchema = T(
  'id,policyId:sn,policyName,policyVersion:i,sourceId,runId:sn,channelId:sn,payloadHash,destination:sn,requestedBy,requestedAt,decidedBy:sn,decidedAt:sn,expiresAt,note:sn,consumedAt:sn,sourceKind:e:run_prompt|channel_message|model_request|assistant_output,status:e:pending|approved|rejected|expired',
);
export type PolicyApproval = Inf<typeof policyApprovalSchema>;
export const policyApprovalDecisionSchema = T('decision:e:approve|reject,note:so:500');

export const violationCaseStatusSchema = E('open,investigating,resolved,dismissed');
export type ViolationCaseStatus = Inf<typeof violationCaseStatusSchema>;
export const violationSeveritySchema = E('low,medium,high');
export type ViolationSeverity = Inf<typeof violationSeveritySchema>;
export const violationSubjectKindSchema = E('user,agent,channel');
export const violationCaseSchema = T(
  'id,createdAt,updatedAt,policyId:sn,policyName,eventId:sn,runId:sn,subjectId,assigneeBusinessId:sn,summary,resolution:sn,subjectKind:e:user|agent|channel,severity:e:low|medium|high,status:e:open|investigating|resolved|dismissed',
);
export type ViolationCase = Inf<typeof violationCaseSchema>;
export const violationCaseUpdateSchema = T(
  'assigneeBusinessId:sno,resolution:sno:1000,status:e?:open|investigating|resolved|dismissed',
);
export type ViolationCaseUpdate = Inf<typeof violationCaseUpdateSchema>;

const toolApprovalRoleSchema = s.regex(
  new RegExp(
    `^(platform:[A-Za-z0-9_]+|agent:(owner|maintainer|user)|channel:(${channelRoleSchema.options.join('|')})|service:(system|mcp))$`,
  ),
);
export const toolApprovalMethodSchema = E('GET,POST,PUT,PATCH,DELETE');
export type ToolApprovalMethod = Inf<typeof toolApprovalMethodSchema>;
export const toolApprovalPolicySchema = T(
  'id,createdAt,updatedAt,agentId:sn,serverId:sn,toolId:sn,pathTemplate:sn,enabled:b,version:i,createdBy,updatedBy,httpMethod:e!:GET|POST|PUT|PATCH|DELETE',
  { role: toolApprovalRoleSchema.nullable(), approvalMode: apiToolApprovalModeSchema },
);
export const toolApprovalPolicyCreateSchema = T(
  'agentId:nen0,serverId:nen0,toolId:nen0,pathTemplate:nen0:500,enabled:b1,httpMethod:e!0:GET|POST|PUT|PATCH|DELETE',
  { role: toolApprovalRoleSchema.nullable().default(null), approvalMode: apiToolApprovalModeSchema },
);
export type ToolApprovalPolicyCreate = Inf<typeof toolApprovalPolicyCreateSchema>;
export const toolApprovalPolicyUpdateSchema = patchOf(toolApprovalPolicyCreateSchema);
export type ToolApprovalPolicyUpdate = Inf<typeof toolApprovalPolicyUpdateSchema>;

export const MAINTENANCE_QUEUE = 'maintenance';
export const auditActorKindSchema = E('user,service,anonymous,agent');
export type AuditActorKind = Inf<typeof auditActorKindSchema>;
export const auditStatusSchema = E('ok,error,denied');
export type AuditStatus = Inf<typeof auditStatusSchema>;
export const scheduleMissedPolicySchema = E('skip,run_once');
const ianaTz = new Set(Intl.supportedValuesOf('timeZone'));
const scheduleTzSchema = tr.min(1, '无效的时区').refine((tz) => tz === 'UTC' || ianaTz.has(tz), '无效的时区');
export const DEFAULT_TIMEZONE = 'Asia/Shanghai';
export const scheduleInputSchema = T(
  'agentId:ne,name:ne:120,prompt:ne:8000,enabled:b1,missedPolicy:e=skip:skip|run_once',
  {
    cron: cronSchema,
    timezone: scheduleTzSchema.default(DEFAULT_TIMEZONE),
  },
);
export type ScheduleInput = Inf<typeof scheduleInputSchema>;
export const scheduleSchema = T(
  'id,createdAt,updatedAt,agentId,agentName:sn,name,cron,timezone,description,prompt,enabled:b,lastRunAt:sn,nextDueAt:sn,missedPolicy:e:skip|run_once',
);
export type Schedule = Inf<typeof scheduleSchema>;
export const schedulePatchSchema = patchOf(scheduleInputSchema.omit({ agentId: true })).extend({
  expectedUpdatedAt: s.optional(),
});
export const scheduleRunSchema = T('id,createdAt,startedAt:sn,endedAt:sn,latencyMs:nn,error:sn,costUsd:sn', {
  status: runStatusSchema,
  errorKind: runErrorKindSchema.nullable(),
});
export type ScheduleRun = Inf<typeof scheduleRunSchema>;

const memoryFileSchema = T('name,size:n,updatedAt:sn');
export type MemoryFile = Inf<typeof memoryFileSchema>;
export const memoryFileListSchema = T('initialized:b', { files: arr(memoryFileSchema) });
export type MemoryFileList = Inf<typeof memoryFileListSchema>;
export const memoryFileContentSchema = T('name,content,updatedAt:sn');

const attentionItemSchema = du('kind', [
  T('kind:l:approval,runId,agentId,agentName:sn,serverId,toolName,createdAt,expiresAt:sn'),
  T('kind:l:failed_run,runId,agentId,agentName:sn,error:sn,endedAt:sn'),
]);
export const attentionSchema = T('total:n', { ...F('approvals,failedRuns', arr(attentionItemSchema)) });
export const utcWindowStart = (days: number, now = new Date()): Date =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - (days - 1) * 86_400_000);
export const utcMonthStart = (now = new Date()): Date => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

export const RETENTION_DEFAULTS = { runDays: 90, messageDays: 30, agentVersions: 50 } as const;
export const ALERT_DEFAULTS = {
  runFailures: { enabled: true, threshold: 5, windowMinutes: 30 },
  queueFailed: { enabled: true, threshold: 1 },
  queueWaiting: { enabled: true, threshold: 100 },
} as const;
export const retentionSettingsSchema = T('runDays:pi,messageDays:pi,agentVersions:pi,updatedAt:sn,updatedBy:sn');
export const retentionUpdateSchema = T('runDays:pio:3650,messageDays:pio:3650,agentVersions:pio:1000');
export type RetentionSettings = Inf<typeof retentionSettingsSchema>;
export type RetentionUpdate = Inf<typeof retentionUpdateSchema>;
export const agentStatsSchema = T(
  'agentId,runCount:n,running:n,failed:n,succeeded:n,totalCost:n,totalTokens:n,errorRate:n,latencyP50:nn,latencyP99:nn,lastRunStartTime:sn',
  { daily: arr(T('day,runs:n,cost:n')) },
);

export const sloSettingsSchema = T(
  'enabled:b,runP95LatencyMs:pi,queueOldestWaitMs:pi,windowMinutes:i:5..1440,runSuccessTarget:n:0..1,providerErrorRateTarget:n:0..1',
);
export type SloSettings = Inf<typeof sloSettingsSchema>;
export const SLO_DEFAULTS = {
  enabled: true,
  windowMinutes: 60,
  runSuccessTarget: 0.95,
  runP95LatencyMs: 120_000,
  queueOldestWaitMs: 60_000,
  providerErrorRateTarget: 0.05,
} as const satisfies SloSettings;
const queueSnapshotSchema = T('name,waiting:i,active:i,completed:i,failed:i,delayed:i,oldestWaitingMs:in');
export type QueueSnapshot = Inf<typeof queueSnapshotSchema>;
const providerMetricSchema = T(
  'providerId,name,enabled:b,priority:i,requests:i,errors:i,errorRate:n,costUsd:n,lastError:sn,lastErrorAt:sn',
);
export type ProviderMetric = Inf<typeof providerMetricSchema>;
const sloStatusSchema = T(
  'key:e:run_success|run_p95_latency|queue_oldest_wait|provider_error_rate,label,target:n,actual:nn,ok:bn,sampleSize:i',
);
export type SloStatus = Inf<typeof sloStatusSchema>;
export function evaluateSloStatuses(i: {
  settings: SloSettings;
  finishedRuns: number;
  successRate: number;
  p95LatencyMs: number | null;
  latencySamples: number;
  queueOldestWaitMs: number | null;
  queueSamples: number;
  providerRequests: number;
  providerErrors: number;
}): SloStatus[] {
  const { settings: st } = i;
  const rows: readonly [SloStatus['key'], string, number, number | null, number, boolean?][] = [
    ['run_success', '运行成功率', st.runSuccessTarget, i.finishedRuns > 0 ? i.successRate : null, i.finishedRuns, true],
    ['run_p95_latency', '运行 P95 延迟', st.runP95LatencyMs, i.p95LatencyMs, i.latencySamples],
    ['queue_oldest_wait', '队列最长等待', st.queueOldestWaitMs, i.queueOldestWaitMs, i.queueSamples],
    [
      'provider_error_rate',
      '模型供应商错误率',
      st.providerErrorRateTarget,
      i.providerRequests > 0 ? i.providerErrors / i.providerRequests : null,
      i.providerRequests,
    ],
  ];
  return rows.map(([key, label, target, actual, sampleSize, ge]) => ({
    key,
    label,
    target,
    actual,
    ok: actual === null ? null : ge ? actual >= target : actual <= target,
    sampleSize,
  }));
}
export const observabilitySnapshotSchema = T('sloWindowMinutes:i,sloEnabled:b,generatedAt', {
  window: T('minutes:i,since'),
  runs: T(
    'total:i,finished:i,succeeded:i,failed:i,timeout:i,cancelled:i,running:i,successRate:n,errorRate:n,p50LatencyMs:nn,p95LatencyMs:nn,p99LatencyMs:nn,costUsd:n,inputTokens:n,outputTokens:n',
  ),
  queues: arr(queueSnapshotSchema),
  providers: arr(providerMetricSchema),
  slo: arr(sloStatusSchema),
  alerts: T('openViolations:i,pendingApprovals:i,recentOpsAlerts:i'),
});

export const QUEUE_REGISTRY = [
  { name: RUNS_QUEUE, apiMonitored: null },
  { name: EVAL_RUNS_QUEUE, apiMonitored: null },
  { name: KNOWLEDGE_JOBS_QUEUE, apiMonitored: null },
  { name: KNOWLEDGE_SYNC_TRIGGERS_QUEUE, apiMonitored: true },
  { name: SCHEDULE_TRIGGERS_QUEUE, apiMonitored: null },
  { name: RUNTIME_ENVIRONMENT_BUILDS_QUEUE, apiMonitored: null },
  { name: SANDBOX_PROBES_QUEUE, apiMonitored: true },
  { name: NATIVE_PLUGINS_QUEUE, apiMonitored: true },
  { name: MAINTENANCE_QUEUE, apiMonitored: true },
  { name: DATA_DOMAIN_BUILDS_QUEUE, apiMonitored: null },
  { name: DATA_DOMAIN_ENRICHMENTS_QUEUE, apiMonitored: null },
] as const;
export type MonitoredQueueName = Extract<(typeof QUEUE_REGISTRY)[number], { apiMonitored: true }>['name'];

export const userEnvVarScopeSchema = E('sandbox,mcp_header,all');
export type UserEnvVarScope = Inf<typeof userEnvVarScopeSchema>;

const RESERVED_SANDBOX_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'PWD',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'NODE_ENV',
  'BUN_INSTALL',
  'SANDBOX_API_URL',
  'CLAUDE_CONFIG_DIR',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'NODE_OPTIONS',
  'BUN_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'BASH_ENV',
  'ENV',
  'ZDOTDIR',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'GIT_SSH_COMMAND',
  'GIT_EXEC_PATH',
]);
const RESERVED_SANDBOX_ENV_PREFIXES = ['ANTHROPIC_', 'CLAUDE_CODE_', 'AGENTPORT_', 'LD_', 'DYLD_'] as const;

export function isReservedSandboxEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (RESERVED_SANDBOX_ENV_KEYS.has(upper)) return true;
  return RESERVED_SANDBOX_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}
export const userEnvVarSchema = T(
  'id,key,maskedValue,hasValue:b,description:sn,scope:e:sandbox|mcp_header|all,createdAt,updatedAt',
);
export type UserEnvVar = Inf<typeof userEnvVarSchema>;
export const userEnvVarUpsertInputSchema = TS(
  'value:ne:16384,description:sn0:500,scope:e=sandbox:sandbox|mcp_header|all',
  {
    key: userEnvVarKeySchema,
  },
);
export type UserEnvVarUpsertInput = Inf<typeof userEnvVarUpsertInputSchema>;

export const onboardingStatusSchema = T(
  'hasModelProvider:b,hasKnowledgeProfile:b,hasKnowledgeBase:b,hasIndexedDocument:b,hasPublishedAgent:b,hasConversation:b',
);
export type OnboardingStatus = Inf<typeof onboardingStatusSchema>;

export const modelProviderDebugInputSchema = TS('prompt:tne:16000,model:tneo:200,maxTokens:io:1..8192');
export type ModelProviderDebugInput = Inf<typeof modelProviderDebugInputSchema>;
export const modelProviderDebugResultSchema = T('text,model,latencyMs:ni,inputTokens:nio,outputTokens:nio');
export type ModelProviderDebugResult = Inf<typeof modelProviderDebugResultSchema>;
export const modelProviderFailoverStateSchema = E('closed,open,half_open');
export type ModelProviderFailoverState = Inf<typeof modelProviderFailoverStateSchema>;
export const modelProviderFailoverItemSchema = T(
  'providerId,name,enabled:b,priority:i,state:e:closed|open|half_open,consecutiveFailures:ni,recentRequests:ni,recentErrors:ni,errorRate:n,lastError:sn,lastErrorAt:sn,lastSuccessAt:sn,cooldownUntil:sn',
);
export type ModelProviderFailoverItem = Inf<typeof modelProviderFailoverItemSchema>;
export const modelProviderFailoverStatusSchema = T('generatedAt,totalFailovers24h:ni', {
  providers: arr(modelProviderFailoverItemSchema),
});
export type ModelProviderFailoverStatus = Inf<typeof modelProviderFailoverStatusSchema>;

export const platformSystemSettingsSchema = T(
  'defaultChatModel:sn,defaultSummaryModel:sn,defaultVisionModel:sn,inviteRegisterEnabled:b,updatedAt:sn,updatedBy:sn',
  {
    defaultRetrievalSettings: knowledgeRetrievalDefaultsSchema.nullable(),
  },
);
export type PlatformSystemSettings = Inf<typeof platformSystemSettingsSchema>;
export const platformSystemSettingsUpdateSchema = TS(
  'defaultChatModel:tneno:200,defaultSummaryModel:tneno:200,defaultVisionModel:tneno:200,inviteRegisterEnabled:bo',
  {
    defaultRetrievalSettings: knowledgeRetrievalDefaultsSchema.nullable().optional(),
  },
).refine((v) => Object.keys(v).length > 0, { message: '至少提供一项修改' });
export type PlatformSystemSettingsUpdate = Inf<typeof platformSystemSettingsUpdateSchema>;

export const inviteLinkSchema = T(
  'id,code,label:sn,roleId,roleName:sn0,departmentId:sn,departmentName:sn0,maxUses:in,usedCount:ni,expiresAt:sn,revokedAt:sn,createdBy,createdAt',
);
export type InviteLink = Inf<typeof inviteLinkSchema>;
export const inviteLinkCreateInputSchema = TS('label:tnen0:120,roleId:ne,departmentId:nen0,expiresAt:ison0', {
  maxUses: posInt.max(100_000).nullable().default(null),
});
export type InviteLinkCreateInput = Inf<typeof inviteLinkCreateInputSchema>;
export const publicInviteInfoSchema = T('valid:b,label:sn,roleName:sn,remainingUses:in,expiresAt:sn');
export type PublicInviteInfo = Inf<typeof publicInviteInfoSchema>;
export const registerByInviteInputSchema = TS('code:tne:128', {
  username: usernameSchema,
  password: passwordSchema,
  name: accountNameSchema,
});
export type RegisterByInviteInput = Inf<typeof registerByInviteInputSchema>;
export const registerByInviteResultSchema = T('userId,username');
export type RegisterByInviteResult = Inf<typeof registerByInviteResultSchema>;
