import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type Client,
  DATASET_ID,
  DISPLAY,
  enc,
  failer,
  nowIso,
  pollUntil,
  readManifest,
  writeManifest,
} from './lib.js';

export const BASE_NAME = DISPLAY;
export const BASE_DESCRIPTION = `DEV-DATA ${DATASET_ID} · 青禾商贸｜采购与售后协作 v1；由 tests/dev-data/knowledge.e2e.ts 生成，请勿手工改名`;
export const PO_NUMBER = 'QH-PO-2026-001';
export const SUPPLIER = '云杉包装';
const PRODUCT = '竹纤维随行杯';
export const FEED_URL = 'https://hnrss.org/newest?count=3';
export const LOCAL_EMBEDDING_PROFILE_NAME = 'e2e-local-embeddings';
export const SOURCE_NAME = `${BASE_NAME}行业动态 RSS`;
const FIXTURE_DIR = fileURLToPath(new URL('../fixtures/dev-data/knowledge/', import.meta.url));
export const fixturePathName = (name: string) => join(FIXTURE_DIR, name);
export const readFixture = (name: string) => readFile(fixturePathName(name), 'utf8');

type DocKey = 'manualPo' | 'manualAfterSales' | 'uploadAcceptance' | 'uploadBamboo' | 'failedImage';
export type FolderKey = 'purchase' | 'afterSales';
export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
export const TERMINAL_JOB_STATUSES = new Set<JobStatus>(['succeeded', 'failed', 'cancelled']);
export const TERMINAL_DOC_STATUSES = new Set<KnowledgeDocument['status']>([
  'ready',
  'failed',
  'disabled',
]);
export const FOLDER_NAMES: Record<FolderKey, string> = {
  purchase: `${BASE_NAME}采购资料`,
  afterSales: `${BASE_NAME}售后资料`,
};
export const TAGS = [PO_NUMBER, SUPPLIER, PRODUCT] as const;

export const DOC_SPECS: Array<{
  key: DocKey;
  title: string;
  folder: FolderKey | null;
  tags: string[];
  expectedStatus: 'ready' | 'disabled' | 'failed';
  fixture: string;
  uploadName: string | null;
  requiredText: string[];
}> = [
  {
    key: 'manualPo',
    title: `${BASE_NAME}采购单 ${PO_NUMBER} 审批说明`,
    folder: 'purchase',
    tags: [PO_NUMBER, SUPPLIER],
    expectedStatus: 'ready',
    fixture: 'manual-po-2026-001.md',
    uploadName: null,
    requiredText: [PO_NUMBER, SUPPLIER, PRODUCT],
  },
  {
    key: 'manualAfterSales',
    title: `${BASE_NAME}售后退换货规则`,
    folder: 'afterSales',
    tags: [PO_NUMBER],
    expectedStatus: 'disabled',
    fixture: 'manual-after-sales.md',
    uploadName: null,
    requiredText: [PO_NUMBER, SUPPLIER, PRODUCT],
  },
  {
    key: 'uploadAcceptance',
    title: `${BASE_NAME}${SUPPLIER}验收记录`,
    folder: 'purchase',
    tags: [SUPPLIER, PO_NUMBER],
    expectedStatus: 'ready',
    fixture: 'upload-yunshan-acceptance.md',
    uploadName: `${BASE_NAME}${SUPPLIER}验收记录.md`,
    requiredText: [PO_NUMBER, SUPPLIER, '缓冲材料厚度'],
  },
  {
    key: 'uploadBamboo',
    title: `${BASE_NAME}${PRODUCT}采购明细`,
    folder: 'purchase',
    tags: [PRODUCT, PO_NUMBER],
    expectedStatus: 'ready',
    fixture: 'upload-bamboo-cup.csv',
    uploadName: `${BASE_NAME}${PRODUCT}采购明细.csv`,
    requiredText: [PO_NUMBER, PRODUCT, SUPPLIER, '---'],
  },
  {
    key: 'failedImage',
    title: `${BASE_NAME}破损图片摄取失败样例`,
    folder: null,
    tags: [],
    expectedStatus: 'failed',
    fixture: 'broken-image.base64',
    uploadName: `${BASE_NAME}破损图片摄取失败样例.png`,
    requiredText: [],
  },
];

export const WIKI_MANUAL = {
  slug: 'qinghe-po-2026-001-guide',
  title: `${BASE_NAME}采购单 ${PO_NUMBER} 协作说明`,
  fixture: 'wiki-manual.md',
};
export const WIKI_GENERATED = {
  slug: 'qinghe-po-2026-001-draft',
  title: `${BASE_NAME}${PO_NUMBER} 采购知识草稿`,
  instruction: `请依据${SUPPLIER}验收记录与${PRODUCT}采购明细，为采购单 ${PO_NUMBER} 生成一份带引用的协作说明。`,
};

export type KnowledgeBase = {
  id: string;
  slug: string;
  name: string;
  description: string;
  status: string;
  embeddingProfileId: string;
  rerankProfileId: string | null;
  settings: { wikiAutoUpdate: boolean };
};
export type KnowledgeDocument = {
  id: string;
  folderId: string | null;
  title: string;
  sourceType: string;
  status: 'pending' | 'processing' | 'ready' | 'failed' | 'disabled';
  currentVersionId: string | null;
  tags: string[];
};
export type WikiPage = {
  id: string;
  slug: string;
  title: string;
  status: 'draft' | 'published' | 'stale' | 'failed';
  currentVersionId: string | null;
};
export type WikiPageDetail = WikiPage & {
  versions: Array<{
    id: string;
    markdown: string;
    sourceChunkIds: string[];
    model: string;
    generatedBy: 'manual' | 'sdk';
  }>;
};
export type KnowledgeSource = {
  id: string;
  type: string;
  name: string;
  status: 'active' | 'paused' | 'disabled' | 'auth_error';
  syncCron: string | null;
  ranges: Array<{ id: string; kind: string; externalId: string; enabled: boolean }>;
};
export type Job = {
  id: string;
  type: string;
  status: JobStatus;
  attempts: number;
  error: string | null;
};
export type ModelProfile = {
  id: string;
  name: string;
  kind: 'embedding' | 'rerank';
  enabled: boolean;
};

export const conflict = failer(`[${DATASET_ID}] 知识数据集冲突：`);
export const gapFailure = failer(`[${DATASET_ID}] 知识数据集缺口：`);
export const verification = failer(`[${DATASET_ID}] 知识数据集验收失败：`);
export function required<T>(v: T | null | undefined, msg: string): T {
  if (v === null || v === undefined) return verification(msg);
  return v;
}

type SyncTask = {
  sourceId: string;
  status: 'requested' | JobStatus | 'unknown';
  jobId: string | null;
  syncRunId: string | null;
  error: string | null;
};
export function newKnowledgeManifest(origin: string) {
  return {
    schemaVersion: 1 as const,
    dataset: DATASET_ID,
    section: 'knowledge' as const,
    source: {
      origin,
      via: 'e2e-ui+api' as const,
      buildCommand: 'bun run dev:data',
      updatedAt: nowIso(),
    },
    base: null as KnowledgeBase | null,
    folders: [] as Array<{ key: FolderKey; id: string; name: string; path: string }>,
    tags: [] as Array<{ name: string; id: string }>,
    documents: {} as Partial<
      Record<DocKey, KnowledgeDocument & { expectedStatus: 'ready' | 'disabled' | 'failed' }>
    >,
    failedIngestion: null as null | {
      documentId: string;
      title: string;
      jobId: string;
      jobStatus: JobStatus;
      attempts: number;
      error: string;
    },
    wiki: {
      manual: null as null | {
        pageId: string;
        slug: string;
        title: string;
        status: WikiPage['status'];
        currentVersionId: string | null;
        versionId: string | null;
        generatedBy: string | null;
      },
      generated: null as null | {
        pageId: string;
        slug: string;
        title: string;
        status: WikiPage['status'];
        versionId: string | null;
        sourceChunkIds: string[];
        model: string | null;
        jobId: string | null;
        jobStatus: string | null;
      },
    },
    feedSource: null as (KnowledgeSource & { rangeIds: string[]; sync: SyncTask | null }) | null,
    costTasks: {
      wikiGenerate: null as null | {
        pageId: string;
        status: 'requested' | JobStatus | 'unknown';
        jobId: string | null;
        versionId: string | null;
        sourceChunkIds: string[];
        error: string | null;
      },
      feedSync: null as SyncTask | null,
    },
    gaps: [] as Array<{ key: string; reason: string; evidence: string[]; recordedAt: string }>,
    status: 'in_progress' as 'in_progress' | 'ready' | 'partial' | 'blocked',
  };
}
export type KnowledgeManifest = ReturnType<typeof newKnowledgeManifest>;

export function assertManifestIdentity(m: KnowledgeManifest) {
  if (m.schemaVersion !== 1 || m.dataset !== DATASET_ID || m.section !== 'knowledge')
    conflict('manifest 身份字段异常');
}
export const loadKnowledgeManifest = () =>
  readManifest<KnowledgeManifest | null>('knowledge', null);
export function saveKnowledgeManifest(m: KnowledgeManifest) {
  m.source.updatedAt = nowIso();
  m.costTasks.feedSync = m.feedSource?.sync ?? null;
  writeManifest('knowledge', m);
}
export function setGap(
  m: KnowledgeManifest,
  key: string,
  reason: string | null,
  evidence: string[] = [],
) {
  m.gaps = m.gaps.filter((e) => e.key !== key);
  if (reason !== null) m.gaps.push({ key, reason, evidence, recordedAt: nowIso() });
}
export const listAll = <T>(c: Client, path: string, params: Record<string, string> = {}) =>
  c.pages<T>(path, { limit: '200', ...params });
export const waitJob = (c: Client, jobId: string) =>
  pollUntil(
    `知识任务 ${jobId}`,
    () => c.get<Job>(`/api/knowledge/jobs/${enc(jobId)}`),
    (j) => TERMINAL_JOB_STATUSES.has(j.status),
    { timeoutMs: 15 * 60_000, intervalMs: 2_000 },
  );
export async function fetchSyncRun(c: Client, sourceId: string, syncRunId: string) {
  const items = await c.items<{ id: string; status: JobStatus; error: string | null }>(
    `/api/knowledge/sources/${enc(sourceId)}/runs?limit=200`,
  );
  return required(
    items.find((r) => r.id === syncRunId),
    `来源 ${sourceId} 找不到同步运行 ${syncRunId}`,
  );
}
