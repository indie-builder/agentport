import type {
  Agent,
  AgentPatch,
  channelMessageInputSchema,
  OutputContent,
  Plugin,
  PluginInput,
  PublicOutputShare,
  PublicQuestionResponse,
  RunListItem,
  RunStatus,
  RunTrigger,
  ChatRequest as SharedChatRequest,
  ConversationDetail as SharedConversationDetail,
  SkillInput,
  WorkspaceFiles,
} from '@agentport/shared';
import type { z } from 'zod';
import { type ApiClient, ApiError, fetchResponse, responseApiError, rpc } from '../orpc.js';
import {
  type ApiOutput,
  byBody,
  byBodyField,
  byCursor,
  byId,
  byIdBody,
  byIdField,
  byIdSig,
  byKeyQuery,
  byOptQuery,
  byPair,
  byPairBody,
  byQuery,
  clientOptions,
  nativeRequest,
  querySearch,
  voidKey,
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

export type ChatAccepted = Extract<
  ApiOutput<ApiClient['chat']['startRun']>,
  { status: 202 }
>['body'];
export type ChatAttachmentInput = NonNullable<SharedChatRequest['attachments']>[number];
export type ConversationDetail = SharedConversationDetail;
export type ConversationSearchOptions = Omit<
  Parameters<ApiClient['chat']['searchConversations']>[0]['query'],
  'limit'
> & { limit?: number };
export type OutputShareList = ApiOutput<ApiClient['outputShares']['list']>;
export type ChannelApproval = ApiOutput<ApiClient['channels']['approve']>;
export type ChannelRunQuestions = ApiOutput<ApiClient['channels']['runQuestions']>;

export type {
  RunDetail,
  RunListItem,
  RunStatus,
  RunStep,
  SubmitRunFeedback,
} from '@agentport/shared';
export type RunList = ApiOutput<ApiClient['runs']['list']>;
export type ApprovalRequest = ApiOutput<ApiClient['runs']['approvals']>['items'][number];
export type RunQuery = Omit<Parameters<ApiClient['runs']['list']>[0]['query'], 'limit'> & {
  limit?: number;
};

async function publicShareRequest<T>(
  id: string,
  token: string,
  suffix: string,
  responseType: 'json' | 'blob',
): Promise<T> {
  let res: Response;
  try {
    res = await fetchResponse(`/api/public/output-shares/${encodeURIComponent(id)}${suffix}`, {
      headers: { authorization: `Bearer ${token}` },
      credentials: 'omit',
      cache: 'no-store',
    });
  } catch (error) {
    if ((error as { name?: string } | null)?.name === 'AbortError') throw error;
    throw new ApiError(0, '连不上分享服务，请检查网络后重试。');
  }
  if (!res.ok) throw await responseApiError(res);
  return (responseType === 'blob' ? await res.blob() : await res.json()) as T;
}

const {
  agents: a,
  chat: c,
  outputShares: os,
  channels: ch,
  runs: r,
  plugins: pl,
  skills: sk,
} = rpc;
const outputPath = (cId: string, runId: string, action: string, path: string) =>
  `/conversations/${cId}/outputs/${encodeURIComponent(runId)}/${action}?path=${encodeURIComponent(path)}`;
const runOutputPath = (id: string, runId: string, action: string, path: string) =>
  `/channels/${id}/runs/${encodeURIComponent(runId)}/outputs/${action}?path=${encodeURIComponent(path)}`;

export default {
  // agents
  agents: byQuery(a.list),
  agentReference: (signal?: AbortSignal) => a.reference({}, clientOptions(signal)),
  agentTags: () => a.tags({}),
  setAgentFavorite: byIdField('favorite', a.favorite),
  archiveAgent: byId(a.archive),
  restoreAgent: byId(a.restore),
  agent: byIdSig(a.get),
  agentBudget: byId(a.budget),
  createAgent: byBody(a.create),
  agentAccess: byId(a.access),
  agentOptions: () => a.options({}),
  agentMembers: byId(a.members),
  setAgentMember: byPairBody('id', 'businessId', a.setMember),
  deleteAgentMember: byPair('id', 'businessId', a.deleteMember),
  transferAgent: byIdField('ownerBusinessId', a.transfer),
  updateAgent: (id: string, input: AgentPatch, exp?: string) =>
    a.update({ params: { id }, body: withUpdatedAt(input, exp) }),
  duplicateAgent: byIdBody(a.duplicate),
  deleteAgent: byId(a.delete),
  agentFiles: (id: string) => a.files({ params: { id }, query: {} }),
  agentVersions: byId(a.versions),
  agentRules: byId(a.rules),
  writeAgentRule: byPairBody('id', 'slug', a.writeRule),
  deleteAgentRule: byPair('id', 'slug', a.deleteRule),
  agentOutputStyles: byId(a.outputStyles),
  writeAgentOutputStyle: byPairBody('id', 'slug', a.writeOutputStyle),
  unselectAgentOutputStyle: byPair('id', 'slug', a.unselectOutputStyle),
  deleteAgentOutputStyle: byPair('id', 'slug', a.deleteOutputStyle),
  agentHooks: byId(a.hooks),
  writeAgentHooksSettings: byIdBody(a.writeHooksSettings),
  writeAgentHookFile: byIdBody(a.writeHookFile),
  deleteAgentHookFile: (id: string, path: string) =>
    a.deleteHookFile({ params: { id }, query: { path } }),
  agentVersion: byPair<'id', 'version', ApiOutput<ApiClient['agents']['version']>, number>(
    'id',
    'version',
    a.version,
  ),
  rollbackAgent: byIdField('version', a.rollback),
  publishAgent: (id: string, note?: string) =>
    a.publish({ params: { id }, body: note ? { note } : {} }),
  offlineAgent: byId(a.offline),
  trialAgent: byIdField('prompt', a.trial),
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
  importAgentFile: byBodyField('agentMd', a.importFile),

  // chat & output shares
  renameConversation: byIdField('title', c.renameConversation),
  deleteConversation: byId(c.deleteConversation),
  conversations: byOptQuery(c.listConversations),
  searchConversations: byOptQuery<
    ConversationSearchOptions,
    ApiOutput<ApiClient['chat']['searchConversations']>
  >(c.searchConversations),
  conversation: byKeyQuery<
    'id',
    Omit<Parameters<ApiClient['chat']['conversation']>[0]['query'], 'limit'> & { limit?: number },
    ApiOutput<ApiClient['chat']['conversation']>
  >('id', c.conversation),
  outputs: byKeyQuery('id', c.listOutputs),
  outputContent: (cId: string, rId: string, path: string, signal?: AbortSignal) =>
    nativeRequest<OutputContent>(outputPath(cId, rId, 'content', path), { signal }),
  outputFile: (id: string, runId: string, path: string, signal?: AbortSignal) =>
    c.output({ params: { id, runId }, query: { path } }, clientOptions(signal)),
  outputBlob: (cId: string, rId: string, path: string, signal?: AbortSignal) =>
    nativeRequest<Blob>(outputPath(cId, rId, 'download', path), { signal, responseType: 'blob' }),
  outputDownloadUrl: (cId: string, rId: string, path: string) =>
    `/api${outputPath(cId, rId, 'download', path)}`,
  outputShares: byKeyQuery('id', os.list),
  createOutputShare: byIdBody(os.create),
  revokeOutputShare: byId(os.revoke),
  publicOutputShare: (id: string, token: string) =>
    publicShareRequest<PublicOutputShare>(id, token, '', 'json'),
  publicOutputShareContent: (id: string, token: string) =>
    publicShareRequest<ApiOutput<ApiClient['outputShares']['publicContent']>>(
      id,
      token,
      '/content',
      'json',
    ),
  publicOutputShareDownload: (id: string, token: string) =>
    publicShareRequest<Blob>(id, token, '/download', 'blob'),
  branchConversation: (id: string, fromMessageId?: string) =>
    c.branchConversation({
      params: { id },
      body: fromMessageId === undefined ? {} : { fromMessageId },
    }),
  regenerate: async (conversationId: string) =>
    (await c.regenerate({ params: { conversationId } })).body,
  callOpenUiTool: async (
    conversationId: string,
    toolName: string,
    body: { args: Record<string, unknown>; messageId: string; blockKey: string },
  ) => (await c.callOpenuiTool({ params: { conversationId, toolName }, body })).body,
  approveOpenUiTool: byPair('conversationId', 'approvalId', c.approveOpenuiTool),
  sendChat: async (body: SharedChatRequest): Promise<ChatAccepted> => {
    const result = await c.startRun({ body });
    if (result.status === 202) return result.body;
    throw new ApiError(204, '该操作已在本地完成，不需要发起运行。');
  },
  saveOpenUiState: byPairBody('conversationId', 'messageId', c.saveOpenuiState),
  cancelRun: voidKey('runId', c.cancelRun),

  // channels
  channels: byCursor(ch.list),
  createChannel: byBody(ch.create),
  channel: byIdSig(ch.detail),
  channelMessages: byKeyQuery('id', ch.messages),
  postChannelMessage: async (id: string, body: z.input<typeof channelMessageInputSchema>) =>
    (await ch.postMessage({ params: { id }, body })).body,
  handoffChannel: byIdBody(ch.handoff),
  markChannelRead: byIdField('seq', ch.markRead),
  bindChannelAgent: byIdBody(ch.addAgent),
  updateChannelAgent: byPairBody('id', 'agentId', ch.updateAgent),
  updateChannel: byIdBody(ch.update),
  addChannelMember: byIdBody(ch.addMember),
  updateChannelMember: (id: string, businessId: string, role: string) =>
    ch.updateMember({
      params: { id, businessId },
      body: { role: role as Parameters<typeof ch.updateMember>[0]['body']['role'] },
    }),
  removeChannelMember: byPair('id', 'businessId', ch.removeMember),
  removeChannelAgent: byPair('id', 'agentId', ch.removeAgent),
  disconnectChannelAgent: byPair('id', 'agentId', ch.disconnectAgent),
  closeChannel: byId(ch.close),
  channelRuns: (id: string, signal?: AbortSignal) =>
    ch.activeRuns({ params: { id }, query: { status: 'active' } }, clientOptions(signal)),
  channelApprovals: byIdSig(ch.approvals),
  approveChannelApproval: byPair('id', 'approvalId', ch.approve),
  denyChannelApproval: byPair('id', 'approvalId', ch.deny),
  stopChannelRun: byPair('id', 'runId', ch.stopRun),
  channelRunDetail: byPair('id', 'runId', ch.runDetail),
  channelRunQuestions: byPair('id', 'runId', ch.runQuestions),
  respondToChannelQuestion: (
    id: string,
    runId: string,
    requestId: string,
    body: PublicQuestionResponse,
  ) => ch.respondToRunQuestion({ params: { id, runId, requestId }, body }),
  channelRunOutputs: (
    id: string,
    runId: string,
    query: { limit?: number; cursor?: string } = {},
    signal?: AbortSignal,
  ) => ch.runOutputs({ params: { id, runId }, query }, clientOptions(signal)),
  channelRunOutputContent: (id: string, runId: string, path: string, signal?: AbortSignal) =>
    nativeRequest<ApiOutput<ApiClient['channels']['runOutputContent']>>(
      runOutputPath(id, runId, 'content', path),
      { signal },
    ),
  channelRunOutputBlob: (id: string, runId: string, path: string, signal?: AbortSignal) =>
    nativeRequest<Blob>(runOutputPath(id, runId, 'download', path), {
      signal,
      responseType: 'blob',
    }),
  channelRunOutputDownloadUrl: (id: string, runId: string, path: string) =>
    `/api${runOutputPath(id, runId, 'download', path)}`,
  channelAttachmentDownloadUrl: (channelId: string, messageId: string, attachmentId: string) =>
    `/api/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}/download`,

  // runs
  runApprovals: byId(r.approvals),
  approveRun: byIdField('approvalId', r.approve),
  denyRun: byIdField('approvalId', r.deny),
  runs: byOptQuery<RunQuery, RunList>(r.list),
  exportRuns: (query: {
    agentId?: string;
    status?: RunStatus;
    trigger?: RunTrigger;
    since?: string;
  }) =>
    nativeRequest<{ format: string; exportedAt: string; items: RunListItem[] }>(
      `/runs/export${querySearch(query)}`,
    ),
  exportRun: (id: string) => nativeRequest<Record<string, unknown>>(`/runs/${id}/export`),
  run: byIdSig(r.detail),
  runQuestions: byId(r.questions),
  runFeedback: byId(r.feedback),
  submitRunFeedback: byIdBody(r.submitFeedback),
  respondToQuestion: byPairBody('id', 'requestId', r.respondToQuestion),
  skillDraftFromRun: byId(r.skillDraft),

  // plugins & skills
  plugins: byOptQuery(pl.list),
  plugin: byId(pl.get),
  updatePlugin: (id: string, input: Partial<PluginInput>, exp?: string) =>
    pl.update({ params: { id }, body: withUpdatedAt(input, exp) }),
  deletePlugin: byId(pl.delete),
  importPlugin: (file: Blob, slug: string, signal?: AbortSignal) =>
    nativeRequest<{ plugin: Plugin; warnings: string[] }>(
      `/plugins/import?slug=${encodeURIComponent(slug)}`,
      { method: 'POST', body: file, signal },
    ),
  nativePlugins: () => pl.native({}),
  installNativePlugin: async (body: Parameters<ApiClient['plugins']['install']>[0]['body']) =>
    (await pl.install({ body })).body,
  importNativePlugin: async (body: Parameters<ApiClient['plugins']['importNative']>[0]['body']) =>
    (await pl.importNative({ body })).body,
  skills: byOptQuery(sk.list),
  createSkill: byBody(sk.create),
  importSkillFile: byBodyField('skillMd', sk.importFile),
  updateSkill: (id: string, input: Partial<SkillInput>, exp?: string) =>
    sk.update({ params: { id }, body: withUpdatedAt(input, exp) }),
  deleteSkill: byId(sk.delete),
  submitSkill: byId(sk.submit),
  approveSkill: byId(sk.approve),
  rejectSkill: byIdField('note', sk.reject),
  skillFiles: byId(sk.files),
  writeSkillFile: (id: string, path: string, content: string) =>
    sk.writeFile({ params: { id, path }, body: { content } }),
  deleteSkillFile: byPair('id', 'path', sk.deleteFile),
};
