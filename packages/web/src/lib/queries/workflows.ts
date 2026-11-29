import type { AgentHooks, AgentWorkflow, OutputStyle, Rule } from '@agentport/shared';
import { queryOptions } from '@tanstack/react-query';
import { api } from '../api.js';
import { agentKeys } from './agents.js';
import { mut } from './client.js';

export const agentRulesQuery = (id: string) =>
  queryOptions<Rule[]>({ queryKey: agentKeys.rules(id), queryFn: () => api.agentRules(id) });
export const agentOutputStylesQuery = (id: string) =>
  queryOptions<OutputStyle[]>({
    queryKey: agentKeys.outputStyles(id),
    queryFn: () => api.agentOutputStyles(id),
  });
export const agentWorkflowsQuery = (id: string) =>
  queryOptions<AgentWorkflow[]>({
    queryKey: agentKeys.workflows(id),
    queryFn: () => api.agentWorkflows(id),
  });
export const agentHooksQuery = (id: string) =>
  queryOptions<AgentHooks>({ queryKey: agentKeys.hooks(id), queryFn: () => api.agentHooks(id) });

const wfKeys = (_d: unknown, v: { agentId: string }) => [
  agentKeys.workflows(v.agentId),
  agentKeys.files(v.agentId),
];
const hkKeys = (_d: unknown, v: { agentId: string }) => [
  agentKeys.hooks(v.agentId),
  agentKeys.files(v.agentId),
];

export const useCreateAgentWorkflow = mut(
  (v: { agentId: string; slug: string; content: string }) =>
    api.createAgentWorkflow(v.agentId, { slug: v.slug, content: v.content }),
  wfKeys,
);
export const useUpdateAgentWorkflow = mut(
  (v: { agentId: string; workflowId: string; content: string; expectedUpdatedAt?: string }) =>
    api.updateAgentWorkflow(v.agentId, v.workflowId, {
      content: v.content,
      ...(v.expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt: v.expectedUpdatedAt }),
    }),
  wfKeys,
);
export const useDeleteAgentWorkflow = mut(
  (v: { agentId: string; workflowId: string }) => api.deleteAgentWorkflow(v.agentId, v.workflowId),
  wfKeys,
);
export const useWriteAgentHooksSettings = mut(
  (v: { agentId: string; enabled: boolean; config: Record<string, unknown> | null }) =>
    api.writeAgentHooksSettings(v.agentId, { enabled: v.enabled, config: v.config }),
  hkKeys,
);
export const useWriteAgentHookFile = mut(
  (v: { agentId: string; path: string; content: string; executable: boolean }) =>
    api.writeAgentHookFile(v.agentId, v),
  hkKeys,
);
export const useDeleteAgentHookFile = mut(
  (v: { agentId: string; path: string }) => api.deleteAgentHookFile(v.agentId, v.path),
  hkKeys,
);
