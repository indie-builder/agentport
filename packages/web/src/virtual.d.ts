declare module 'virtual:orpc-routes' {
  import type { AnyContractRouter } from '@orpc/contract';

  export const orpcRoutes: AnyContractRouter;
  export const errorCodes: readonly string[];
  export const statusErrorCodes: Readonly<Record<number, string>>;
}

declare module 'virtual:shared-enums' {
  import type * as S from '@agentport/shared';
  import type { z } from 'zod';

  export const AGENT_ROLES: readonly (typeof S.AGENT_ROLES)[number][];
  export const AUDIT_STATUSES: readonly z.infer<typeof S.auditStatusSchema>[];
  export const AUDIT_ACTOR_KINDS: readonly z.infer<typeof S.auditActorKindSchema>[];
  export const RUN_STATUSES: readonly z.infer<typeof S.runStatusSchema>[];
  export const RUN_TRIGGERS: readonly z.infer<typeof S.runTriggerSchema>[];
  export const RESOURCE_KINDS: readonly z.infer<typeof S.resourceKindSchema>[];
  export const POLICY_APPROVAL_STATUSES: readonly z.infer<typeof S.policyApprovalStatusSchema>[];
  export const CONTENT_POLICY_ACTIONS: readonly z.infer<typeof S.contentPolicyActionSchema>[];
  export const POLICY_SOURCE_KINDS: readonly z.infer<typeof S.policySourceKindSchema>[];
  export const VIOLATION_CASE_STATUSES: readonly z.infer<typeof S.violationCaseStatusSchema>[];
  export const KNOWLEDGE_BASE_STATUSES: readonly z.infer<typeof S.knowledgeBaseStatusSchema>[];
  export const RUNTIME_ENV_VERSION_STATUSES: readonly z.infer<typeof S.runtimeEnvironmentVersionStatusSchema>[];
  export const DATA_DOMAIN_QUERY_LOG_STATUSES: readonly z.infer<typeof S.dataDomainQueryLogStatusSchema>[];
  export const KNOWLEDGE_DOCUMENT_STATUSES: readonly z.infer<typeof S.knowledgeDocumentStatusSchema>[];
  export const KNOWLEDGE_CONTENT_KINDS: readonly z.infer<typeof S.knowledgeContentKindSchema>[];
}
