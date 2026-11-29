import type {
  ChannelRole,
  channelMessageInputSchema,
  PublicQuestionResponse,
} from '@agentport/shared';
import type { z } from 'zod';
import type { ApiClient } from '../orpc.js';
import { rpc } from '../orpc.js';
import {
  type ApiOutput,
  byBody,
  byCursor,
  byId,
  byIdBody,
  byIdSig,
  clientOptions,
  nativeRequest,
} from './shared.js';

export type ChannelApproval = ApiOutput<ApiClient['channels']['approve']>;
export type ChannelRunQuestions = ApiOutput<ApiClient['channels']['runQuestions']>;
type ChannelRunOutputContent = ApiOutput<ApiClient['channels']['runOutputContent']>;

const c = rpc.channels;
const runOutputPath = (id: string, runId: string, action: string, path: string) =>
  `/channels/${id}/runs/${encodeURIComponent(runId)}/outputs/${action}?path=${encodeURIComponent(path)}`;

export default {
  channels: byCursor(c.list),
  createChannel: byBody(c.create),
  channel: byIdSig(c.detail),
  channelMessages: (
    id: string,
    query: { after?: number; before?: number; limit?: number } = {},
    signal?: AbortSignal,
  ) => c.messages({ params: { id }, query }, clientOptions(signal)),
  postChannelMessage: async (id: string, body: z.input<typeof channelMessageInputSchema>) =>
    (await c.postMessage({ params: { id }, body })).body,
  handoffChannel: byIdBody(c.handoff),
  markChannelRead: (id: string, seq: number) => c.markRead({ params: { id }, body: { seq } }),
  bindChannelAgent: byIdBody(c.addAgent),
  updateChannelAgent: (id: string, agentId: string, body: { autoWakeOnAll: boolean }) =>
    c.updateAgent({ params: { id, agentId }, body }),
  updateChannel: byIdBody(c.update),
  addChannelMember: byIdBody(c.addMember),
  updateChannelMember: (id: string, businessId: string, role: ChannelRole) =>
    c.updateMember({ params: { id, businessId }, body: { role } }),
  removeChannelMember: (id: string, businessId: string) =>
    c.removeMember({ params: { id, businessId } }),
  removeChannelAgent: (id: string, agentId: string) => c.removeAgent({ params: { id, agentId } }),
  disconnectChannelAgent: (id: string, agentId: string) =>
    c.disconnectAgent({ params: { id, agentId } }),
  closeChannel: byId(c.close),
  channelRuns: (id: string, signal?: AbortSignal) =>
    c.activeRuns({ params: { id }, query: { status: 'active' } }, clientOptions(signal)),
  channelApprovals: byIdSig(c.approvals),
  approveChannelApproval: (id: string, approvalId: string) =>
    c.approve({ params: { id, approvalId } }),
  denyChannelApproval: (id: string, approvalId: string) => c.deny({ params: { id, approvalId } }),
  stopChannelRun: (id: string, runId: string) => c.stopRun({ params: { id, runId } }),
  channelRunDetail: (id: string, runId: string, signal?: AbortSignal) =>
    c.runDetail({ params: { id, runId } }, clientOptions(signal)),
  channelRunQuestions: (id: string, runId: string, signal?: AbortSignal) =>
    c.runQuestions({ params: { id, runId } }, clientOptions(signal)),
  respondToChannelQuestion: (
    id: string,
    runId: string,
    requestId: string,
    body: PublicQuestionResponse,
  ) => c.respondToRunQuestion({ params: { id, runId, requestId }, body }),
  channelRunOutputs: (
    id: string,
    runId: string,
    query: { limit?: number; cursor?: string } = {},
    signal?: AbortSignal,
  ) => c.runOutputs({ params: { id, runId }, query }, clientOptions(signal)),
  channelRunOutputContent: (id: string, runId: string, path: string, signal?: AbortSignal) =>
    nativeRequest<ChannelRunOutputContent>(runOutputPath(id, runId, 'content', path), { signal }),
  channelRunOutputBlob: (id: string, runId: string, path: string, signal?: AbortSignal) =>
    nativeRequest<Blob>(runOutputPath(id, runId, 'download', path), {
      signal,
      responseType: 'blob',
    }),
  channelRunOutputDownloadUrl: (id: string, runId: string, path: string) =>
    `/api${runOutputPath(id, runId, 'download', path)}`,
  channelAttachmentDownloadUrl: (channelId: string, messageId: string, attachmentId: string) =>
    `/api/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}/download`,
};
