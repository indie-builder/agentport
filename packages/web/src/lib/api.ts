import type * as S from '@agentport/shared';
import {
  ApiError,
  authenticatedFetch,
  type ApiClient as C,
  fetchResponse,
  responseApiError,
  rpc,
} from './orpc.js';

export type * from '@agentport/shared';
export { ApiError, describeError, errorMessage } from './orpc.js';

type O<T extends (...a: never[]) => unknown> = Awaited<ReturnType<T>>;
type I<T extends (...a: never[]) => unknown> = Parameters<T>[0];
type AG = C['agents'];
type CH = C['channels'];
type EV = C['eval'];
type KB = C['knowledge']['bases'];
type KD = C['knowledge']['documents'];
type KW = C['knowledge']['wiki'];

export type AgentFiles = S.WorkspaceFiles;
export type AgentListParams = I<AG['list']>['query'];
export type AgentSummary = O<AG['list']>['items'][number];
export type AgentWriteResult = O<AG['update']>;
export type AgentMemberList = O<AG['members']>;
export type AgentVersionSummary = O<AG['versions']>[number];
export type AuditEntry = O<C['audit']['list']>['items'][number];
export type AuditStatus = AuditEntry['status'];
export type AuditQuery = Omit<I<C['audit']['list']>['query'], 'limit'> & { limit?: number };
export type CreateAccountInput = Omit<I<C['auth']['accounts']['create']>['body'], 'restore'> & {
  restore: boolean;
};
export type ChannelApproval = O<CH['approve']>;
export type ChannelRunQuestions = O<CH['runQuestions']>;
export type ChannelRunOutputContent = O<CH['runOutputContent']>;
export type ChatAccepted = Extract<O<C['chat']['startRun']>, { status: 202 }>['body'];
export type ConversationDetail = S.ConversationDetail;
export type ConversationSearchOptions = Omit<
  I<C['chat']['searchConversations']>['query'],
  'limit'
> & {
  limit?: number;
};
export type OutputShareList = O<C['outputShares']['list']>;
export type EvalTarget = NonNullable<I<EV['runs']['create']>['body']['target']>;
export type EvalCase = O<EV['cases']['list']>['items'][number];
export type EvalSampleCandidate = O<EV['cases']['sampleCandidates']>[number];
export type EvalResult = O<EV['runs']['detail']>['results'][number];
export type HealthLive = { status: string };
export type HealthReady = { status: 'ok' | 'degraded'; db: 'ok' | 'error'; redis: 'ok' | 'error' };
export type HealthProbe<T> = {
  reachable: boolean;
  httpStatus: number | null;
  body: T | null;
  error: string | null;
};
export type KnowledgeFolder = O<KB['folders']>[number];
export type KnowledgeTag = O<KB['tags']>[number];
export type KnowledgeContentKind = S.KnowledgeTarget['kind'];
export type KnowledgeVersionOrigin = S.KnowledgeDocumentVersion['origin'];
export type KnowledgeSearchOptions = Partial<Omit<S.KnowledgeSearchQuery, 'q'>> &
  Pick<S.KnowledgeSearchQuery, 'q'>;
export type KnowledgeFaqDetail = O<C['knowledge']['faqs']['get']>;
export type KnowledgeFaqSummary = O<KB['faqs']>['items'][number];
export type KnowledgeBatchResult = O<KB['batch']>['results'][number];
export type KnowledgeFaqBatchResult = O<KB['faqBatch']>['body'];
export type KnowledgeBatchInput = I<KB['batch']>['body'];
export type KnowledgeManualDraft = O<KD['manual']>;
export type KnowledgeSearchResponse = S.KnowledgeSearchResult;
export type KnowledgeWikiDiff = S.KnowledgeWikiVersionDiff;
export type KnowledgeDocumentDiff = O<KD['diff']>;
export type KnowledgeSource = O<KB['sources']>['items'][number];
export type KnowledgeWikiVersion = O<KW['versions']>['items'][number];
export type KnowledgeVersionImage = O<C['knowledge']['versions']['details']>['images'][number];
export type KnowledgeWikiPageDetail = O<KW['get']>;
export type KnowledgeModelProfile = O<C['knowledge']['modelProfiles']['create']>;
export type RunList = O<C['runs']['list']>;
export type ApprovalRequest = O<C['runs']['approvals']>['items'][number];
export type RunQuery = Omit<I<C['runs']['list']>['query'], 'limit'> & { limit?: number };
export type SecurityEventQuery = Omit<I<C['security']['events']['list']>['query'], 'limit'> & {
  limit?: number;
};
type AgentImportResult = {
  agent: S.Agent;
  createdServers: string[];
  reusedServers: string[];
  createdSkills: string[];
  createdSubAgents: string[];
  warnings: string[];
};

const clientOptions = (signal?: AbortSignal): { signal?: AbortSignal } =>
  signal ? { signal } : {};

export async function nativeRequest<T>(
  path: string,
  {
    method = 'GET',
    body,
    signal,
    responseType = 'json',
    onResponse,
  }: {
    method?: string;
    body?: unknown;
    signal?: AbortSignal | undefined;
    responseType?: 'json' | 'blob' | 'text';
    onResponse?: (r: Response) => void;
  } = {},
): Promise<T> {
  const res = await authenticatedFetch(`/api${path}`, {
    method,
    ...(signal ? { signal } : {}),
    ...(body === undefined
      ? {}
      : {
          headers: {
            'content-type':
              body instanceof Blob ? body.type || 'application/zip' : 'application/json',
          },
          body: body instanceof Blob ? body : JSON.stringify(body),
        }),
  });
  if (!res.ok) throw await responseApiError(res);
  if (res.status === 204) return undefined as T;
  onResponse?.(res);
  return (
    responseType === 'text'
      ? await res.text()
      : responseType === 'blob'
        ? await res.blob()
        : await res.json()
  ) as T;
}

async function shareReq<T>(
  id: string,
  token: string,
  suffix: string,
  kind: 'json' | 'blob',
): Promise<T> {
  let res: Response;
  try {
    res = await fetchResponse(`/api/public/output-shares/${encodeURIComponent(id)}${suffix}`, {
      headers: { authorization: `Bearer ${token}` },
      credentials: 'omit',
      cache: 'no-store',
    });
  } catch (e) {
    if ((e as { name?: string } | null)?.name === 'AbortError') throw e;
    throw new ApiError(0, '连不上分享服务，请检查网络后重试。');
  }
  if (!res.ok) throw await responseApiError(res);
  return (kind === 'blob' ? await res.blob() : await res.json()) as T;
}

async function probeHealth<T>(path: string): Promise<HealthProbe<T>> {
  try {
    const r = await fetch(path, { credentials: 'include' });
    return {
      reachable: true,
      httpStatus: r.status,
      body: (await r.json().catch(() => null)) as T | null,
      error: null,
    };
  } catch {
    return {
      reachable: false,
      httpStatus: null,
      body: null,
      error: '连不上 API 服务：进程未启动、端口未发布，或被反向代理拦截。',
    };
  }
}

const qs = (obj: Record<string, string | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(obj)) if (v) p.set(k, v);
  return p.size ? `?${p.toString()}` : '';
};
const enc = encodeURIComponent;

export const api = {
  agent: (id: string, signal?: AbortSignal) =>
    rpc.agents.get({ params: { id } }, clientOptions(signal)),
  subAgentFileUrl: (a: string, c: string) => `/api/agents/${a}/subagents/${c}/file`,
  exportAgent: (id: string, signal?: AbortSignal, onWarnings?: (w: string[]) => void) =>
    nativeRequest<Blob>(`/export/agents/${id}`, {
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
  importAgent: (file: Blob, signal?: AbortSignal, envId?: string) =>
    nativeRequest<AgentImportResult>(
      `/import/agents${envId ? `?runtimeEnvironmentId=${enc(envId)}` : ''}`,
      {
        method: 'POST',
        body: file,
        signal,
      },
    ),
  importAgentFile: (agentMd: string) => rpc.agents.importFile({ body: { agentMd } }),
  exportAudit: (q: AuditQuery = {}) =>
    nativeRequest<{ format: string; exportedAt: string; items: AuditEntry[] }>(
      `/audit/export${qs({ action: q.action, status: q.status, target: q.target, actor: q.actor, actorKind: q.actorKind, since: q.since })}`,
    ),
  verifyAudit: (query: { afterSeq?: number; limit?: number } = {}) => rpc.audit.verify({ query }),
  me: () => rpc.auth.me(),
  login: (username: string, password: string) => rpc.auth.login({ body: { username, password } }),
  channelRunOutputDownloadUrl: (id: string, r: string, p: string) =>
    `/api/channels/${id}/runs/${enc(r)}/outputs/download?path=${enc(p)}`,
  channelAttachmentDownloadUrl: (c: string, m: string, a: string) =>
    `/api/channels/${enc(c)}/messages/${enc(m)}/attachments/${enc(a)}/download`,
  conversation: (
    id: string,
    query: Omit<I<C['chat']['conversation']>['query'], 'limit'> & { limit?: number } = {},
    signal?: AbortSignal,
  ) => rpc.chat.conversation({ params: { id }, query }, clientOptions(signal)),
  outputDownloadUrl: (c: string, r: string, p: string) =>
    `/api/conversations/${c}/outputs/${enc(r)}/download?path=${enc(p)}`,
  publicOutputShare: (id: string, t: string) => shareReq<S.PublicOutputShare>(id, t, '', 'json'),
  publicOutputShareContent: (id: string, t: string) =>
    shareReq<O<C['outputShares']['publicContent']>>(id, t, '/content', 'json'),
  publicOutputShareDownload: (id: string, t: string) => shareReq<Blob>(id, t, '/download', 'blob'),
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
  saveOpenUiState: (
    conversationId: string,
    messageId: string,
    body: { blockKey: string; state: Record<string, unknown> },
  ) => rpc.chat.saveOpenuiState({ params: { conversationId, messageId }, body }),
  exportEvalDataset: (id: string) =>
    nativeRequest<S.EvalDataset>(`/eval/cases/export?agentId=${enc(id)}`),
  exportEvalRun: (id: string) => nativeRequest<S.EvalRunExport>(`/eval/runs/${enc(id)}/export`),
  healthMetrics: async () => {
    const p = await probeHealth<S.HealthMetrics>('/health/metrics');
    return p.reachable && p.httpStatus === 200 ? p.body : null;
  },
  healthLive: () => probeHealth<HealthLive>('/health/live'),
  healthReady: () => probeHealth<HealthReady>('/health/ready'),
  knowledgeOriginalUrl: (v: string) => `/api/knowledge/versions/${v}/content`,
  knowledgeVersionImageUrl: (v: string, n: string) =>
    `/api/knowledge/versions/${enc(v)}/images/${enc(n)}`,
  agentMemoryDownloadUrl: (id: string) => `/api/agents/${id}/memory/download`,
  personalMemoryDownloadUrl: '/api/me/memory/download',
  personalExportRuns: (query: S.PersonalRunExportQuery) => rpc.personal.exportRuns({ query }),
  exportRuns: (q: {
    agentId?: string;
    status?: S.RunStatus;
    trigger?: S.RunTrigger;
    since?: string;
  }) =>
    nativeRequest<{ format: string; exportedAt: string; items: S.RunListItem[] }>(
      `/runs/export${qs({ agentId: q.agentId, status: q.status, trigger: q.trigger, since: q.since })}`,
    ),
  exportRun: (id: string) => nativeRequest<Record<string, unknown>>(`/runs/${id}/export`),
  server: (id: string) => rpc.servers.get({ params: { id } }),
};
