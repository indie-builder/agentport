import { z } from 'zod';

export const ID_PREFIXES = {
  server: 'srv',
  tool: 'tool',
  agent: 'agt',
  agentVersion: 'av',
  runtimeEnvironment: 'rte',
  runtimeEnvironmentVersion: 'rtev',
  dataDomain: 'dd',
  dataDomainVersion: 'ddv',
  dataDomainIdentity: 'ddi',
  dataDomainQueryLog: 'ddq',
  dataDomainQueryApproval: 'dqa',
  dataDomainEnrichmentProposal: 'dxp',
  skill: 'skl',
  skillFile: 'skf',
  agentWorkflow: 'awf',
  agentHookFile: 'ahk',
  plugin: 'plg',
  pluginFile: 'plf',
  rule: 'rule',
  outputStyle: 'ost',
  conversation: 'conv',
  message: 'msg',
  channel: 'chn',
  channelMessage: 'chm',
  run: 'run',
  runInstruction: 'rin',
  question: 'q',
  approval: 'apr',
  runFeedback: 'rfb',
  notification: 'ntf',
  schedule: 'sch',
  audit: 'aud',
  evalCase: 'ec',
  evalRun: 'er',
  evalResult: 'evr',
  knowledgeBase: 'kb',
  knowledgeFolder: 'kfd',
  knowledgeDocument: 'kdoc',
  knowledgeVersion: 'kdv',
  knowledgeChunk: 'kchk',
  knowledgeTag: 'ktag',
  knowledgeJob: 'kjob',
  knowledgeSource: 'ksrc',
  knowledgeSourceRange: 'krng',
  knowledgeSyncRun: 'ksyn',
  knowledgeSyncItem: 'ksit',
  knowledgeWikiPage: 'kwp',
  knowledgeWikiVersion: 'kwv',
  knowledgeModelProfile: 'kmp',
  outputShare: 'osh',
  apiToken: 'atk',
  webhookEndpoint: 'whe',
  webhookDelivery: 'whd',
  webhookEvent: 'evt',
  externalRequest: 'xrq',
  memoryChange: 'mch',
  department: 'dep',
  budgetLimit: 'bl',
  resourceGrant: 'rgr',
  role: 'role',
  modelProvider: 'mpr',
  modelProviderRequest: 'mpl',
  contentPolicy: 'cpl',
  policyEvent: 'pev',
  policyApproval: 'pap',
  violationCase: 'vic',
  toolApprovalPolicy: 'tap',
} as const;

export type EntityIdKind = keyof typeof ID_PREFIXES;

const TYPEID_SUFFIX_RE = /^[0-9a-hjkmnp-tv-z]{26}$/;

export function isTypeId(entity: EntityIdKind, value: string): boolean {
  const prefix = ID_PREFIXES[entity];
  return value.startsWith(`${prefix}_`) && TYPEID_SUFFIX_RE.test(value.slice(prefix.length + 1));
}

export function typeIdSchema(entity: EntityIdKind) {
  const prefix = ID_PREFIXES[entity];
  return z.string().refine((v) => isTypeId(entity, v), `ID 格式无效，期望 ${prefix}_ 开头的 TypeID`);
}
