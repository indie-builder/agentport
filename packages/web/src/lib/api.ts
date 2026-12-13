import type * as S from '@agentport/shared';

import { type ApiClient as C, ApiError, authenticatedFetch, fetchResponse, responseApiError, rpc } from './orpc.js';

export type * from '@agentport/shared';
export { ApiError, describeError, errorMessage } from './orpc.js';

type O<T extends (...a: never[]) => unknown> = Awaited<ReturnType<T>>;
type I<T extends (...a: never[]) => unknown> = Parameters<T>[0];
type AG = C['agents'];
type EV = C['eval'];
type KB = C['knowledge']['bases'];
type KW = C['knowledge']['wiki'];

export type AgentFiles = S.WorkspaceFiles;
export type AgentSummary = O<AG['list']>['items'][number];
export type AgentVersionSummary = O<AG['versions']>[number];
export type AuditEntry = O<C['audit']['list']>['items'][number];
export type AuditStatus = AuditEntry['status'];
export type AuditQuery = Omit<I<C['audit']['list']>['query'], 'limit'> & { limit?: number };
export type ChannelApproval = O<C['channels']['approve']>;
export type ChatAccepted = Extract<O<C['chat']['startRun']>, { status: 202 }>['body'];
export type EvalTarget = NonNullable<I<EV['runs']['create']>['body']['target']>;
export type EvalCase = O<EV['cases']['list']>['items'][number];
export type EvalSampleCandidate = O<EV['cases']['sampleCandidates']>[number];
export type EvalResult = O<EV['runs']['detail']>['results'][number];
export type HealthReady = { status: 'ok' | 'degraded'; db: 'ok' | 'error'; redis: 'ok' | 'error' };
export type HealthProbe<T> = { reachable: boolean; httpStatus: number | null; body: T | null; error: string | null };
export type KnowledgeFolder = O<KB['folders']>[number];
export type KnowledgeTag = O<KB['tags']>[number];
export type KnowledgeContentKind = S.KnowledgeTarget['kind'];
export type KnowledgeVersionOrigin = S.KnowledgeDocumentVersion['origin'];
export type KnowledgeFaqDetail = O<C['knowledge']['faqs']['get']>;
export type KnowledgeFaqSummary = O<KB['faqs']>['items'][number];
export type KnowledgeBatchResult = O<KB['batch']>['results'][number];
export type KnowledgeFaqBatchResult = O<KB['faqBatch']>['body'];
export type KnowledgeBatchInput = I<KB['batch']>['body'];
export type KnowledgeSearchResponse = S.KnowledgeSearchResult;
export type KnowledgeSource = O<KB['sources']>['items'][number];
export type KnowledgeWikiVersion = O<KW['versions']>['items'][number];
export type KnowledgeWikiPageDetail = O<KW['get']>;
export type KnowledgeModelProfile = O<C['knowledge']['modelProfiles']['create']>;
export type ApprovalRequest = O<C['runs']['approvals']>['items'][number];
type ImportRes = { agent: S.Agent } & Record<
  'createdServers' | 'reusedServers' | 'createdSkills' | 'createdSubAgents' | 'warnings',
  string[]
>;
type ResKind = 'json' | 'blob' | 'text';

const enc = encodeURIComponent;
const sig = (signal?: AbortSignal): { signal?: AbortSignal } => (signal ? { signal } : {});
const qs = (obj: Record<string, string | undefined>) => {
  const p = new URLSearchParams(Object.entries(obj).filter((e): e is [string, string] => Boolean(e[1])));
  return p.size ? `?${p.toString()}` : '';
};
const parseRes = <T>(r: Response, k?: ResKind) =>
  (k === 'text' ? r.text() : k === 'blob' ? r.blob() : r.json()) as Promise<T>;

export async function nativeRequest<T>(
  path: string,
  {
    body,
    method = 'GET',
    signal,
    responseType,
    onResponse,
  }: {
    method?: string;
    body?: unknown;
    signal?: AbortSignal | undefined;
    responseType?: ResKind;
    onResponse?: (r: Response) => void;
  } = {},
): Promise<T> {
  const init: RequestInit = { method, ...sig(signal) };
  if (body instanceof Blob) Object.assign(init, { headers: { 'content-type': body.type || 'application/zip' }, body });
  else if (body !== undefined)
    Object.assign(init, { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const res = await authenticatedFetch(`/api${path}`, init);
  if (!res.ok) throw await responseApiError(res);
  if (res.status === 204) return undefined as T;
  onResponse?.(res);
  return parseRes<T>(res, responseType);
}

async function shareReq<T>(
  id: string,
  token: string,
  suffix: string,
  kind: 'json' | 'blob',
  signal?: AbortSignal,
): Promise<T> {
  let res: Response;
  try {
    res = await fetchResponse(`/api/public/output-shares/${enc(id)}${suffix}`, {
      headers: { authorization: `Bearer ${token}` },
      credentials: 'omit',
      cache: 'no-store',
      ...sig(signal),
    });
  } catch (e) {
    if ((e as { name?: string } | null)?.name === 'AbortError') throw e;
    throw new ApiError(0, '连不上分享服务，请检查网络后重试。');
  }
  if (!res.ok) throw await responseApiError(res);
  return parseRes<T>(res, kind);
}

async function probeHealth<T>(path: string, signal?: AbortSignal): Promise<HealthProbe<T>> {
  try {
    const r = await fetch(path, { credentials: 'include', ...sig(signal) });
    return { reachable: true, httpStatus: r.status, body: (await r.json().catch(() => null)) as T | null, error: null };
  } catch (e) {
    if ((e as { name?: string } | null)?.name === 'AbortError') throw e;
    return {
      reachable: false,
      httpStatus: null,
      body: null,
      error: '连不上 API 服务：进程未启动、端口未发布，或被反向代理拦截。',
    };
  }
}

export const api = {
  agent: (id: string, s?: AbortSignal) => rpc.agents.get({ params: { id } }, sig(s)),
  subAgentFileUrl: (a: string, c: string) => `/api/agents/${a}/subagents/${c}/file`,
  exportAgent: (id: string, signal?: AbortSignal, onWarnings?: (w: string[]) => void) =>
    nativeRequest<Blob>(`/agents/${id}/export`, {
      signal,
      responseType: 'blob',
      onResponse: (r) => {
        const raw = onWarnings && r.headers.get('x-package-warnings');
        if (!raw) return;
        try {
          const p: unknown = JSON.parse(decodeURIComponent(raw));
          if (Array.isArray(p)) onWarnings(p.filter((x) => typeof x === 'string'));
        } catch (e) {
          console.warn('Invalid x-package-warnings header', e);
        }
      },
    }),
  importAgent: (body: Blob, signal?: AbortSignal, envId?: string) =>
    nativeRequest<ImportRes>(`/agents/import${qs({ runtimeEnvironmentId: envId })}`, { method: 'POST', body, signal }),
  importAgentFile: (agentMd: string) => rpc.agents.importFile({ body: { agentMd } }),
  exportAudit: ({ action, status, target, actor, actorKind, since }: AuditQuery = {}) =>
    nativeRequest<{ format: string; exportedAt: string; items: AuditEntry[] }>(
      `/audit/export${qs({ action, status, target, actor, actorKind, since })}`,
    ),
  verifyAudit: (query: { afterSeq?: number; limit?: number } = {}) => rpc.audit.verify({ query }),
  login: (username: string, password: string) => rpc.auth.login({ body: { username, password } }),
  channelRunOutputDownloadUrl: (id: string, r: string, p: string) =>
    `/api/channels/${id}/runs/${enc(r)}/outputs/download?path=${enc(p)}`,
  channelAttachmentDownloadUrl: (c: string, m: string, a: string) =>
    `/api/channels/${enc(c)}/messages/${enc(m)}/attachments/${enc(a)}/download`,
  conversation: (
    id: string,
    query: Omit<I<C['chat']['conversation']>['query'], 'limit'> & { limit?: number } = {},
    s?: AbortSignal,
  ) => rpc.chat.conversation({ params: { id }, query }, sig(s)),
  outputDownloadUrl: (c: string, r: string, p: string) =>
    `/api/conversations/${c}/outputs/${enc(r)}/download?path=${enc(p)}`,
  publicOutputShare: (id: string, t: string, s?: AbortSignal) => shareReq<S.PublicOutputShare>(id, t, '', 'json', s),
  publicOutputShareContent: (id: string, t: string, s?: AbortSignal) =>
    shareReq<O<C['outputShares']['publicContent']>>(id, t, '/content', 'json', s),
  publicOutputShareDownload: (id: string, t: string, s?: AbortSignal) => shareReq<Blob>(id, t, '/download', 'blob', s),
  regenerate: async (conversationId: string): Promise<ChatAccepted> =>
    (await rpc.chat.regenerate({ params: { conversationId } })).body,
  callOpenUiTool: async (
    conversationId: string,
    toolName: string,
    body: { args: Record<string, unknown>; messageId: string; blockKey: string },
  ) => (await rpc.chat.callOpenuiTool({ params: { conversationId, toolName }, body })).body,
  approveOpenUiTool: (conversationId: string, approvalId: string) =>
    rpc.chat.approveOpenuiTool({ params: { conversationId, approvalId } }),
  sendChat: async (body: S.ChatRequest): Promise<ChatAccepted> => {
    const res = await rpc.chat.startRun({ body });
    if (res.status === 202) return res.body;
    throw new ApiError(204, '该操作已在本地完成，不需要发起运行。');
  },
  addInstruction: (runId: string, content: string) => rpc.chat.addInstruction({ params: { runId }, body: { content } }),
  saveOpenUiState: (
    conversationId: string,
    messageId: string,
    body: { blockKey: string; state: Record<string, unknown> },
  ) => rpc.chat.saveOpenuiState({ params: { conversationId, messageId }, body }),
  exportEvalDataset: (id: string) => nativeRequest<S.EvalDataset>(`/eval/cases/export?agentId=${enc(id)}`),
  exportEvalRun: (id: string) => nativeRequest<S.EvalRunExport>(`/eval/runs/${enc(id)}/export`),
  healthMetrics: async (s?: AbortSignal) => {
    const p = await probeHealth<S.HealthMetrics>('/health/metrics', s);
    return p.reachable && p.httpStatus === 200 ? p.body : null;
  },
  healthLive: (s?: AbortSignal) => probeHealth<{ status: string }>('/health/live', s),
  healthReady: (s?: AbortSignal) => probeHealth<HealthReady>('/health/ready', s),
  knowledgeOriginalUrl: (v: string) => `/api/knowledge/versions/${v}/content`,
  knowledgeVersionImageUrl: (v: string, n: string) => `/api/knowledge/versions/${enc(v)}/images/${enc(n)}`,
  agentMemoryDownloadUrl: (id: string) => `/api/agents/${id}/memory/download`,
  personalMemoryDownloadUrl: '/api/me/memory/download',
  personalExportRuns: (query: S.PersonalRunExportQuery) => rpc.personal.exportRuns({ query }),
  exportRuns: (q: { agentId?: string; status?: S.RunStatus; trigger?: S.RunTrigger; since?: string }) =>
    nativeRequest<{ format: string; exportedAt: string; items: S.RunListItem[] }>(`/runs/export${qs(q)}`),
  exportRun: (id: string) => nativeRequest<Record<string, unknown>>(`/runs/${id}/export`),
  runScheduleNow: (id: string) =>
    nativeRequest<{ runId: string; conversationId: string }>(`/schedules/${enc(id)}/run`, { method: 'POST' }),
  server: (id: string) => rpc.servers.get({ params: { id } }),
};
