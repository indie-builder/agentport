import type {
  OutputContent,
  PublicOutputShare,
  ChatRequest as SharedChatRequest,
  ConversationDetail as SharedConversationDetail,
} from '@agentport/shared';
import { type ApiClient, ApiError, fetchResponse, responseApiError, rpc } from '../orpc.js';
import {
  type ApiOutput,
  byId,
  byIdBody,
  byOptQuery,
  clientOptions,
  nativeRequest,
  voidKey,
} from './shared.js';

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

export type ChatAccepted = Extract<
  ApiOutput<ApiClient['chat']['startRun']>,
  { status: 202 }
>['body'];
export type ChatAttachmentInput = NonNullable<SharedChatRequest['attachments']>[number];
export type ConversationDetail = SharedConversationDetail;
type ConversationPageOptions = Omit<
  Parameters<ApiClient['chat']['conversation']>[0]['query'],
  'limit'
> & { limit?: number };
export type ConversationSearchOptions = Omit<
  Parameters<ApiClient['chat']['searchConversations']>[0]['query'],
  'limit'
> & { limit?: number };
export type OutputShareList = ApiOutput<ApiClient['outputShares']['list']>;
type PublicOutputShareContent = ApiOutput<ApiClient['outputShares']['publicContent']>;

const c = rpc.chat;
const os = rpc.outputShares;
const outputPath = (conversationId: string, runId: string, action: string, path: string) =>
  `/conversations/${conversationId}/outputs/${encodeURIComponent(runId)}/${action}?path=${encodeURIComponent(path)}`;

export default {
  renameConversation: (id: string, title: string) =>
    c.renameConversation({ params: { id }, body: { title } }),
  deleteConversation: byId(c.deleteConversation),
  conversations: byOptQuery(c.listConversations),
  searchConversations: byOptQuery<
    ConversationSearchOptions,
    ApiOutput<ApiClient['chat']['searchConversations']>
  >(c.searchConversations),
  conversation: (id: string, query: ConversationPageOptions = {}, signal?: AbortSignal) =>
    c.conversation({ params: { id }, query }, clientOptions(signal)),
  outputs: (
    id: string,
    query: { limit?: number; cursor?: string; runId?: string } = {},
    signal?: AbortSignal,
  ) => c.listOutputs({ params: { id }, query }, clientOptions(signal)),
  outputContent: (conversationId: string, runId: string, path: string, signal?: AbortSignal) =>
    nativeRequest<OutputContent>(outputPath(conversationId, runId, 'content', path), { signal }),
  outputFile: (id: string, runId: string, path: string, signal?: AbortSignal) =>
    c.output({ params: { id, runId }, query: { path } }, clientOptions(signal)),
  outputBlob: (conversationId: string, runId: string, path: string, signal?: AbortSignal) =>
    nativeRequest<Blob>(outputPath(conversationId, runId, 'download', path), {
      signal,
      responseType: 'blob',
    }),
  outputDownloadUrl: (conversationId: string, runId: string, path: string) =>
    `/api${outputPath(conversationId, runId, 'download', path)}`,
  outputShares: (id: string, query: { runId: string; path: string }, signal?: AbortSignal) =>
    os.list({ params: { id }, query }, clientOptions(signal)),
  createOutputShare: byIdBody(os.create),
  revokeOutputShare: byId(os.revoke),
  publicOutputShare: (id: string, token: string) =>
    publicShareRequest<PublicOutputShare>(id, token, '', 'json'),
  publicOutputShareContent: (id: string, token: string) =>
    publicShareRequest<PublicOutputShareContent>(id, token, '/content', 'json'),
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
  approveOpenUiTool: (conversationId: string, approvalId: string) =>
    c.approveOpenuiTool({ params: { conversationId, approvalId } }),
  sendChat: async (body: SharedChatRequest): Promise<ChatAccepted> => {
    const result = await c.startRun({ body });
    if (result.status === 202) return result.body;
    throw new ApiError(204, '该操作已在本地完成，不需要发起运行。');
  },
  saveOpenUiState: (
    conversationId: string,
    messageId: string,
    body: { blockKey: string; state: Record<string, unknown> },
  ) => c.saveOpenuiState({ params: { conversationId, messageId }, body }),
  cancelRun: voidKey('runId', c.cancelRun),
};
