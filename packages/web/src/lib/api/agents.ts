import type { Agent, AgentPatch, WorkspaceFiles } from '@agentport/shared';
import type { ApiClient } from '../orpc.js';
import { rpc } from '../orpc.js';
import {
  type ApiOutput,
  byBody,
  byId,
  byIdBody,
  byIdSig,
  byQuery,
  clientOptions,
  nativeRequest,
  withUpdatedAt,
} from './shared.js';

export type AgentFiles = WorkspaceFiles;

interface AgentImportResult {
  agent: Agent;
  createdServers: string[];
  reusedServers: string[];
  createdSkills: string[];
  createdSubAgents: string[];
  warnings: string[];
}

export type AgentListParams = Parameters<ApiClient['agents']['list']>[0]['query'];
export type AgentSummary = ApiOutput<ApiClient['agents']['list']>['items'][number];
export type AgentWriteResult = ApiOutput<ApiClient['agents']['update']>;
export type AgentMemberList = ApiOutput<ApiClient['agents']['members']>;
export type AgentVersionSummary = ApiOutput<ApiClient['agents']['versions']>[number];

const a = rpc.agents;

export default {
  agents: byQuery(a.list),
  agentReference: (signal?: AbortSignal) => a.reference({}, clientOptions(signal)),
  agentTags: () => a.tags({}),
  setAgentFavorite: (id: string, favorite: boolean) =>
    a.favorite({ params: { id }, body: { favorite } }),
  archiveAgent: byId(a.archive),
  restoreAgent: byId(a.restore),
  agent: byIdSig(a.get),
  agentBudget: byId(a.budget),
  createAgent: byBody(a.create),
  agentAccess: byId(a.access),
  agentOptions: () => a.options({}),
  agentMembers: byId(a.members),
  setAgentMember: (
    id: string,
    businessId: string,
    body: { canUse: boolean; canMaintain: boolean },
  ) => a.setMember({ params: { id, businessId }, body }),
  deleteAgentMember: (id: string, businessId: string) =>
    a.deleteMember({ params: { id, businessId } }),
  transferAgent: (id: string, ownerBusinessId: string) =>
    a.transfer({ params: { id }, body: { ownerBusinessId } }),
  updateAgent: (id: string, input: AgentPatch, expectedUpdatedAt?: string) =>
    a.update({ params: { id }, body: withUpdatedAt(input, expectedUpdatedAt) }),
  duplicateAgent: byIdBody(a.duplicate),
  deleteAgent: byId(a.delete),
  agentFiles: (id: string) => a.files({ params: { id }, query: {} }),
  agentVersions: byId(a.versions),
  agentRules: byId(a.rules),
  writeAgentRule: (id: string, slug: string, body: { content: string; globs: string }) =>
    a.writeRule({ params: { id, slug }, body }),
  deleteAgentRule: (id: string, slug: string) => a.deleteRule({ params: { id, slug } }),
  agentOutputStyles: byId(a.outputStyles),
  writeAgentOutputStyle: (
    id: string,
    slug: string,
    body: { description: string; keepCodingInstructions: boolean; body: string },
  ) => a.writeOutputStyle({ params: { id, slug }, body }),
  unselectAgentOutputStyle: (id: string, slug: string) =>
    a.unselectOutputStyle({ params: { id, slug } }),
  deleteAgentOutputStyle: (id: string, slug: string) =>
    a.deleteOutputStyle({ params: { id, slug } }),
  agentHooks: byId(a.hooks),
  writeAgentHooksSettings: byIdBody(a.writeHooksSettings),
  writeAgentHookFile: byIdBody(a.writeHookFile),
  deleteAgentHookFile: (id: string, path: string) =>
    a.deleteHookFile({ params: { id }, query: { path } }),
  agentVersion: (id: string, version: number) => a.version({ params: { id, version } }),
  rollbackAgent: (id: string, version: number) => a.rollback({ params: { id }, body: { version } }),
  publishAgent: (id: string, note?: string) =>
    a.publish({ params: { id }, body: note ? { note } : {} }),
  offlineAgent: byId(a.offline),
  trialAgent: (id: string, prompt: string) => a.trial({ params: { id }, body: { prompt } }),
  subAgentFileUrl: (agentId: string, childId: string) =>
    `/api/agents/${agentId}/subagents/${childId}/file`,
  exportAgent: (id: string, signal?: AbortSignal, onWarnings?: (warnings: string[]) => void) =>
    nativeRequest<Blob>(`/export/agents/${id}`, {
      signal,
      responseType: 'blob',
      onResponse: (response) => {
        const raw = onWarnings ? response.headers.get('x-package-warnings') : null;
        if (raw === null || !onWarnings) return;
        try {
          const parsed: unknown = JSON.parse(decodeURIComponent(raw));
          if (Array.isArray(parsed)) onWarnings(parsed.filter((item) => typeof item === 'string'));
        } catch (error) {
          console.warn('Invalid x-package-warnings header', error);
        }
      },
    }),
  importAgent: (file: Blob, signal?: AbortSignal, runtimeEnvironmentId?: string) =>
    nativeRequest<AgentImportResult>(
      `/import/agents${runtimeEnvironmentId === undefined ? '' : `?runtimeEnvironmentId=${encodeURIComponent(runtimeEnvironmentId)}`}`,
      { method: 'POST', body: file, signal },
    ),
  importAgentFile: (agentMd: string) => a.importFile({ body: { agentMd } }),
};
