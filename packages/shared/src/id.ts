import { z } from 'zod';

const PREFIX_SPEC =
  'server:srv,tool:tool,agent:agt,agentVersion:av,runtimeEnvironment:rte,runtimeEnvironmentVersion:rtev,dataDomain:dd,dataDomainVersion:ddv,dataDomainIdentity:ddi,dataDomainQueryLog:ddq,dataDomainQueryApproval:dqa,dataDomainEnrichmentProposal:dxp,skill:skl,skillFile:skf,agentWorkflow:awf,agentHookFile:ahk,plugin:plg,pluginFile:plf,rule:rule,outputStyle:ost,conversation:conv,message:msg,channel:chn,channelMessage:chm,run:run,runInstruction:rin,question:q,approval:apr,runFeedback:rfb,notification:ntf,schedule:sch,audit:aud,evalCase:ec,evalRun:er,evalResult:evr,knowledgeBase:kb,knowledgeFolder:kfd,knowledgeDocument:kdoc,knowledgeVersion:kdv,knowledgeChunk:kchk,knowledgeTag:ktag,knowledgeJob:kjob,knowledgeSource:ksrc,knowledgeSourceRange:krng,knowledgeSyncRun:ksyn,knowledgeSyncItem:ksit,knowledgeWikiPage:kwp,knowledgeWikiVersion:kwv,knowledgeModelProfile:kmp,outputShare:osh,apiToken:atk,webhookEndpoint:whe,webhookDelivery:whd,webhookEvent:evt,externalRequest:xrq,embedChannel:emb,imChannel:imc,imChannelBinding:imb,inviteLink:inv,userEnvVar:uev,memoryChange:mch,department:dep,budgetLimit:bl,resourceGrant:rgr,role:role,modelProvider:mpr,modelProviderRequest:mpl,contentPolicy:cpl,policyEvent:pev,policyApproval:pap,violationCase:vic,toolApprovalPolicy:tap' as const;

type Split<S extends string, Acc extends string = never> = S extends `${infer H},${infer R}`
  ? Split<R, Acc | H>
  : Acc | S;
type PrefixMap<S extends string> = {
  readonly [P in Split<S> as P extends `${infer K}:${string}` ? K : never]: P extends `${string}:${infer V}`
    ? V
    : never;
};

export const ID_PREFIXES = Object.fromEntries(PREFIX_SPEC.split(',').map((p) => p.split(':'))) as PrefixMap<
  typeof PREFIX_SPEC
>;
export type EntityIdKind = keyof typeof ID_PREFIXES;

const TYPEID_SUFFIX_PATTERN = '[0-9a-hjkmnp-tv-z]{26}';
const TYPEID_SUFFIX_RE = new RegExp(`^${TYPEID_SUFFIX_PATTERN}$`);
export const isTypeId = (entity: EntityIdKind, value: string): boolean => {
  const prefix = ID_PREFIXES[entity];
  return value.startsWith(`${prefix}_`) && TYPEID_SUFFIX_RE.test(value.slice(prefix.length + 1));
};
export const typeIdSchema = (entity: EntityIdKind) => {
  const prefix = ID_PREFIXES[entity];
  return z
    .string()
    .regex(new RegExp(`^${prefix}_${TYPEID_SUFFIX_PATTERN}$`), `ID 格式无效，期望 ${prefix}_ 开头的 TypeID`);
};
