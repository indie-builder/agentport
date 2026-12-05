import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Browser, test } from '@e2e-dev/web';
import { type App, expect, type Screen } from 'e2e';
import {
  api,
  apiAllPages,
  DATASET_ID,
  datasetPath,
  enc,
  exactlyOne,
  must,
  poll,
  readManifest,
  writeManifest,
} from '../support/business-dataset.js';

const BASE_NAME = '【青禾演示】';
const SUBJECT = '青禾商贸｜采购与售后协作';
const BASE_DESC = `DEV-DATA ${DATASET_ID} · ${SUBJECT} v1；由 tests/dev-data/knowledge.e2e.ts 生成，请勿手工改名`;
const PO = 'QH-PO-2026-001';
const SUPPLIER = '云杉包装';
const PRODUCT = '竹纤维随行杯';
const FEED_URL = 'https://hnrss.org/newest?count=3';
const SOURCE_NAME = `${BASE_NAME}行业动态 RSS`;
const FIXTURE_DIR = fileURLToPath(new URL('../fixtures/dev-data/knowledge/', import.meta.url));
const TERM_JOB = new Set(['succeeded', 'failed', 'cancelled']);
const TERM_DOC = new Set(['ready', 'failed', 'disabled']);
const FOLDERS = { purchase: `${BASE_NAME}采购资料`, afterSales: `${BASE_NAME}售后资料` } as const;
const TAGS = [PO, SUPPLIER, PRODUCT] as const;
const WIKI_MANUAL = {
  slug: 'qinghe-po-2026-001-guide',
  title: `${BASE_NAME}采购单 ${PO} 协作说明`,
  fixture: 'wiki-manual.md',
};
const WIKI_GEN = {
  slug: 'qinghe-po-2026-001-draft',
  title: `${BASE_NAME}${PO} 采购知识草稿`,
  instruction: `请依据${SUPPLIER}验收记录与${PRODUCT}采购明细，为采购单 ${PO} 生成一份带引用的协作说明。`,
};

type DocKey = 'manualPo' | 'manualAfterSales' | 'uploadAcceptance' | 'uploadBamboo' | 'failedImage';
type FolderKey = keyof typeof FOLDERS;
type ExpStatus = 'ready' | 'disabled' | 'failed';
type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

type DocRow = readonly [
  DocKey,
  string,
  string,
  FolderKey | null,
  string[],
  ExpStatus,
  string,
  string | null,
  string[],
];
const DOC_ROWS: readonly DocRow[] = [
  [
    'manualPo',
    '手写采购单审批说明（实际摄取 ready）',
    `${BASE_NAME}采购单 ${PO} 审批说明`,
    'purchase',
    [PO, SUPPLIER],
    'ready',
    'manual-po-2026-001.md',
    null,
    [PO, SUPPLIER, PRODUCT],
  ],
  [
    'manualAfterSales',
    '手写售后规则（摄取 ready 后停用）',
    `${BASE_NAME}售后退换货规则`,
    'afterSales',
    [PO],
    'disabled',
    'manual-after-sales.md',
    null,
    [PO, SUPPLIER, PRODUCT],
  ],
  [
    'uploadAcceptance',
    '上传 Markdown 验收记录（实际摄取 ready）',
    `${BASE_NAME}${SUPPLIER}验收记录`,
    'purchase',
    [SUPPLIER, PO],
    'ready',
    'upload-yunshan-acceptance.md',
    `${BASE_NAME}${SUPPLIER}验收记录.md`,
    [PO, SUPPLIER, '缓冲材料厚度'],
  ],
  [
    'uploadBamboo',
    '上传 CSV 采购明细（实际摄取 ready，表格分块）',
    `${BASE_NAME}${PRODUCT}采购明细`,
    'purchase',
    [PRODUCT, PO],
    'ready',
    'upload-bamboo-cup.csv',
    `${BASE_NAME}${PRODUCT}采购明细.csv`,
    [PO, PRODUCT, SUPPLIER, '---'],
  ],
  [
    'failedImage',
    '上传损坏 PNG（入口接受，worker 真实摄取失败）',
    `${BASE_NAME}破损图片摄取失败样例`,
    null,
    [],
    'failed',
    'broken-image.base64',
    `${BASE_NAME}破损图片摄取失败样例.png`,
    [],
  ],
];
const DOC_SPECS = DOC_ROWS.map(
  ([key, scenario, title, folder, tags, expectedStatus, fixture, uploadName, requiredText]) => ({
    key,
    scenario,
    title,
    folder,
    tags,
    expectedStatus,
    fixture,
    uploadName,
    requiredText,
  }),
);
type DocSpec = (typeof DOC_SPECS)[number];

type KB = {
  id: string;
  slug: string;
  name: string;
  description: string;
  status: string;
  embeddingProfileId: string;
  rerankProfileId: string | null;
  settings: { chunkTokens: number; chunkOverlap: number; wikiAutoUpdate: boolean };
};
type Folder = { id: string; parentId: string | null; name: string; path: string };
type KDoc = {
  id: string;
  folderId: string | null;
  title: string;
  sourceType: string;
  mimeType: string;
  status: string;
  currentVersionId: string | null;
  tags: string[];
};
type Chunk = { id: string; kind: string; content: string; enabled: boolean };
type WikiPage = {
  id: string;
  slug: string;
  title: string;
  status: string;
  currentVersionId: string | null;
};
type WikiVer = {
  id: string;
  markdown: string;
  sourceChunkIds: string[];
  model: string;
  generatedBy: 'manual' | 'sdk';
};
type WikiDetail = WikiPage & { versions: WikiVer[] };
type KSource = {
  id: string;
  type: string;
  name: string;
  status: string;
  syncCron: string | null;
  ranges: { id: string; kind: string; externalId: string; enabled: boolean }[];
};
type Job = {
  id: string;
  type: string;
  status: JobStatus;
  attempts: number;
  error: string | null;
};
type SyncRun = {
  id: string;
  status: JobStatus;
  stats: { listed: number; created: number; updated: number; disabled: number; failed: number };
  error: string | null;
};
type ModelProfile = { id: string; name: string; kind: 'embedding' | 'rerank'; enabled: boolean };
type WikiGenTask = {
  pageId: string;
  pageTitle: string;
  instruction: string;
  status: 'requested' | JobStatus | 'unknown';
  jobId: string | null;
  requestedAt: string;
  finishedAt: string | null;
  versionId: string | null;
  sourceChunkIds: string[];
  error: string | null;
};
type FeedSyncTask = {
  sourceId: string;
  status: 'requested' | JobStatus | 'unknown';
  jobId: string | null;
  syncRunId: string | null;
  requestedAt: string;
  finishedAt: string | null;
  error: string | null;
  runStatus: JobStatus | null;
  stats: SyncRun['stats'] | null;
  importedDocumentIds: string[];
  importedDocuments: { id: string; title: string; status: string }[];
};
type KnowledgeManifest = {
  schemaVersion: 1;
  dataset: string;
  section: 'knowledge';
  namespace: string;
  displayName: string;
  subject: string;
  descriptionMarker: string;
  source: { origin: string; via: 'e2e-ui+api'; buildCommand: string; updatedAt: string };
  plan: {
    folders: { key: FolderKey; name: string }[];
    tags: string[];
    documents: { key: DocKey; title: string; expectedStatus: ExpStatus }[];
    wiki: {
      manualSlug: string;
      manualTitle: string;
      generatedSlug: string;
      generatedTitle: string;
    };
    feedUrl: string;
  };
  base: KB | null;
  folders: { key: FolderKey; id: string; name: string; path: string }[];
  tags: { name: string; id: string }[];
  documents: Partial<
    Record<
      DocKey,
      {
        id: string;
        title: string;
        scenario: string;
        expectedStatus: ExpStatus;
        status: string;
        currentVersionId: string | null;
        folderId: string | null;
        tags: string[];
        sourceType: string;
        mimeType: string;
      }
    >
  >;
  failedIngestion: null | {
    documentId: string;
    title: string;
    jobId: string;
    jobStatus: JobStatus;
    attempts: number;
    error: string;
  };
  wiki: {
    manual: null | {
      pageId: string;
      slug: string;
      title: string;
      status: string;
      currentVersionId: string | null;
      versionId: string | null;
      generatedBy: string | null;
    };
    generated: null | {
      pageId: string;
      slug: string;
      title: string;
      status: string;
      versionId: string | null;
      sourceChunkIds: string[];
      model: string | null;
      jobId: string | null;
      jobStatus: WikiGenTask['status'] | null;
    };
  };
  feedSource: null | {
    id: string;
    name: string;
    type: 'feed';
    status: string;
    syncCron: string | null;
    rangeIds: string[];
    ranges: KSource['ranges'];
    sync: FeedSyncTask | null;
  };
  costTasks: { wikiGenerate: WikiGenTask | null; feedSync: FeedSyncTask | null };
  relations: {
    baseId: string | null;
    folderIds: string[];
    documentFolderIds: Record<string, string | null>;
    documentTags: Record<string, string[]>;
    wiki: { manualPageId: string | null; generatedPageId: string | null };
    sourceRangeIds: string[];
  };
  gaps: { key: string; reason: string; evidence: string[]; recordedAt: string }[];
  status: 'in_progress' | 'ready' | 'partial' | 'blocked';
};

const now = () => new Date().toISOString();
function conflict(m: string): never {
  throw new Error(`[${DATASET_ID}] 知识数据集冲突：${m}。构建不会覆盖已有对象或改用随机名称。`);
}
function gapFail(m: string): never {
  throw new Error(`[${DATASET_ID}] 知识数据集缺口：${m}。未伪造摄取、生成或同步结果。`);
}
function verifyFail(m: string): never {
  throw new Error(`[${DATASET_ID}] 知识数据集验收失败：${m}`);
}
const chk = (ok: boolean, m: string) => {
  if (!ok) verifyFail(m);
};
const list = <T>(b: Browser, p: string, q: Record<string, string> = {}) => {
  const sp = new URLSearchParams({ ...q, limit: '200' });
  return apiAllPages<T>(b, `${p}?${sp}`);
};
const readFix = (n: string) => readFile(join(FIXTURE_DIR, n), 'utf8');
const findOne = <T>(xs: T[], label: string) => {
  if (xs.length > 1) conflict(`${label}对应 ${xs.length} 个`);
  return xs[0] ?? null;
};
const parseOrigin = (raw: string, fail: (m: string) => never) => {
  try {
    return new URL(raw).origin;
  } catch {
    fail(`manifest origin 不是合法 URL：${raw}`);
  }
};
const setGap = (m: KnowledgeManifest, key: string, reason: string, evidence: string[]) => {
  const entry = { key, reason, evidence, recordedAt: now() };
  const i = m.gaps.findIndex((g) => g.key === key);
  if (i >= 0) m.gaps[i] = entry;
  else m.gaps.push(entry);
};
const clearGap = (m: KnowledgeManifest, key: string) => {
  m.gaps = m.gaps.filter((g) => g.key !== key);
};
const save = (m: KnowledgeManifest) => {
  m.source.updatedAt = now();
  const documentFolderIds: Record<string, string | null> = {};
  const documentTags: Record<string, string[]> = {};
  for (const s of DOC_SPECS) {
    documentFolderIds[s.key] = m.documents[s.key]?.folderId ?? null;
    documentTags[s.key] = m.documents[s.key]?.tags ?? [];
  }
  m.costTasks.feedSync = m.feedSource?.sync ?? null;
  m.relations = {
    baseId: m.base?.id ?? null,
    folderIds: m.folders.map((f) => f.id),
    documentFolderIds,
    documentTags,
    wiki: {
      manualPageId: m.wiki.manual?.pageId ?? null,
      generatedPageId: m.wiki.generated?.pageId ?? null,
    },
    sourceRangeIds: m.feedSource?.rangeIds ?? [],
  };
  writeManifest('knowledge', m);
};
const newManifest = (origin: string): KnowledgeManifest => ({
  schemaVersion: 1,
  dataset: DATASET_ID,
  section: 'knowledge',
  namespace: DATASET_ID,
  displayName: BASE_NAME,
  subject: SUBJECT,
  descriptionMarker: BASE_DESC,
  source: { origin, via: 'e2e-ui+api', buildCommand: 'bun run dev:data', updatedAt: now() },
  plan: {
    folders: (Object.entries(FOLDERS) as [FolderKey, string][]).map(([key, name]) => ({
      key,
      name,
    })),
    tags: [...TAGS],
    documents: DOC_SPECS.map(({ key, title, expectedStatus }) => ({ key, title, expectedStatus })),
    wiki: {
      manualSlug: WIKI_MANUAL.slug,
      manualTitle: WIKI_MANUAL.title,
      generatedSlug: WIKI_GEN.slug,
      generatedTitle: WIKI_GEN.title,
    },
    feedUrl: FEED_URL,
  },
  base: null,
  folders: [],
  tags: [],
  documents: {},
  failedIngestion: null,
  wiki: { manual: null, generated: null },
  feedSource: null,
  costTasks: { wikiGenerate: null, feedSync: null },
  relations: {
    baseId: null,
    folderIds: [],
    documentFolderIds: {},
    documentTags: {},
    wiki: { manualPageId: null, generatedPageId: null },
    sourceRangeIds: [],
  },
  gaps: [],
  status: 'in_progress',
});

const docRec = (s: DocSpec, d: KDoc) => ({
  id: d.id,
  title: d.title,
  scenario: s.scenario,
  expectedStatus: s.expectedStatus,
  status: d.status,
  currentVersionId: d.currentVersionId,
  folderId: d.folderId,
  tags: d.tags,
  sourceType: d.sourceType,
  mimeType: d.mimeType,
});
const srcRec = (s: KSource, sync: FeedSyncTask | null) => ({
  id: s.id,
  name: s.name,
  type: 'feed' as const,
  status: s.status,
  syncCron: s.syncCron,
  rangeIds: s.ranges.map((r) => r.id),
  ranges: s.ranges.map(({ id, kind, externalId, enabled }) => ({ id, kind, externalId, enabled })),
  sync,
});
const waitJob = (b: Browser, id: string) =>
  poll(
    () => api<Job>(b, `/api/knowledge/jobs/${enc(id)}`),
    (j) => TERM_JOB.has(j.status),
    `知识任务 ${id}`,
    15 * 60_000,
    2_000,
  );
const findBase = async (b: Browser) =>
  findOne(
    (await list<KB>(b, '/api/knowledge/bases')).filter((x) => x.slug === DATASET_ID),
    `slug ${DATASET_ID}`,
  );
const findDoc = async (b: Browser, baseId: string, title: string) =>
  findOne(
    (await list<KDoc>(b, `/api/knowledge/bases/${enc(baseId)}/documents`)).filter(
      (d) => d.title === title,
    ),
    `文档「${title}」`,
  );
const findWiki = async (b: Browser, baseId: string, slug: string) =>
  findOne(
    (await list<WikiPage>(b, `/api/knowledge/bases/${enc(baseId)}/wiki-pages`)).filter(
      (p) => p.slug === slug,
    ),
    `Wiki ${slug}`,
  );
const getWiki = (b: Browser, id: string) =>
  api<WikiDetail>(b, `/api/knowledge/wiki-pages/${enc(id)}?limit=200`);
const getSyncRun = async (b: Browser, srcId: string, runId: string) => {
  const p = await api<{ items: SyncRun[] }>(
    b,
    `/api/knowledge/sources/${enc(srcId)}/runs?limit=200`,
  );
  return must(
    p.items.find((r) => r.id === runId),
    `来源 ${srcId} 找不到同步运行 ${runId}`,
  );
};

async function ensureLocalEmbedding(b: Browser): Promise<ModelProfile | null> {
  const endpointUrl = process.env.E2E_EMBEDDING_URL?.trim();
  if (!endpointUrl) return null;
  const target = {
    endpointUrl,
    model: process.env.E2E_EMBEDDING_MODEL?.trim() || 'local-deterministic',
    embeddingProtocol: 'openai',
    imageInputEnabled: false,
    enabled: true,
  } as const;
  const profiles = await api<ModelProfile[]>(b, '/api/knowledge/model-profiles');
  const hit = profiles.find((p) => p.kind === 'embedding' && p.name === 'e2e-local-embeddings');
  return hit
    ? api<ModelProfile>(b, `/api/knowledge/model-profiles/${enc(hit.id)}`, {
        method: 'PATCH',
        body: target,
      })
    : api<ModelProfile>(b, '/api/knowledge/model-profiles', {
        method: 'POST',
        body: { kind: 'embedding', name: 'e2e-local-embeddings', ...target },
      });
}

async function ensureFoldersAndTags(m: KnowledgeManifest, b: Browser, baseId: string) {
  const folders = await api<Folder[]>(b, `/api/knowledge/bases/${enc(baseId)}/folders`);
  const fIds = {} as Record<FolderKey, string>;
  const prevFolders = m.folders;
  m.folders = [];
  for (const [key, name] of Object.entries(FOLDERS) as [FolderKey, string][]) {
    let f = findOne(
      folders.filter((x) => x.name === name),
      `文件夹「${name}」`,
    );
    const rec = prevFolders.find((x) => x.key === key);
    if (!f && rec) conflict(`manifest 文件夹 ${rec.id} 已不存在`);
    if (!f) {
      f = await api<Folder>(b, `/api/knowledge/bases/${enc(baseId)}/folders`, {
        method: 'POST',
        body: { parentId: null, name },
      });
    } else if (f.parentId !== null || f.path !== `/${name}`) {
      conflict(`文件夹「${name}」位置为 ${f.path}`);
    } else if (rec && rec.id !== f.id) conflict(`文件夹「${name}」ID 与 manifest 不一致`);
    fIds[key] = f.id;
    m.folders.push({ key, id: f.id, name: f.name, path: f.path });
  }
  const tags = await api<{ id: string; name: string }[]>(
    b,
    `/api/knowledge/bases/${enc(baseId)}/tags`,
  );
  const prevTags = m.tags;
  m.tags = [];
  for (const name of TAGS) {
    let t = findOne(
      tags.filter((x) => x.name === name),
      `标签「${name}」`,
    );
    const rec = prevTags.find((x) => x.name === name);
    if (!t && rec) conflict(`manifest 标签 ${rec.id} 已不存在`);
    if (!t) {
      t = await api<{ id: string; name: string }>(b, `/api/knowledge/bases/${enc(baseId)}/tags`, {
        method: 'POST',
        body: { name },
      });
    } else if (rec && rec.id !== t.id) conflict(`标签「${name}」ID 与 manifest 不一致`);
    m.tags.push({ name, id: t.id });
  }
  save(m);
  return fIds;
}

async function ensureDocuments(
  app: App,
  screen: Screen,
  b: Browser,
  m: KnowledgeManifest,
  baseId: string,
  fIds: Record<FolderKey, string>,
) {
  const existing = await list<KDoc>(b, `/api/knowledge/bases/${enc(baseId)}/documents`);
  for (const s of DOC_SPECS) {
    const found = findOne(
      existing.filter((d) => d.title === s.title),
      `文档「${s.title}」`,
    );
    const rec = m.documents[s.key];
    if (!found && rec) conflict(`manifest 文档「${s.title}」(${rec.id}) 已不存在`);
    if (found && rec && rec.id !== found.id) conflict(`文档「${s.title}」ID 与 manifest 不一致`);
    if (found) {
      m.documents[s.key] = docRec(s, found);
      save(m);
      continue;
    }
    if (s.uploadName === null) {
      await app.open(`/knowledge/${baseId}`);
      await screen.getByRole('button', { name: '导入', exact: true }).tap();
      await screen.getByRole('menuitem', '手写文档').tap();
      await b.locator('#knowledge-manual-title').fill(s.title);
      if (s.tags.length > 0) await b.locator('#knowledge-manual-tags').fill(s.tags.join(', '));
      await b
        .locator('[contenteditable="true"][aria-label="正文（Markdown）"]')
        .fill(await readFix(s.fixture));
      await screen.getByRole('dialog').getByRole('button', { name: '导入', exact: true }).tap();
      await screen.getByRole('dialog').waitFor({ state: 'hidden' });
    }
  }

  const missingUploads = DOC_SPECS.filter(
    (s) => s.uploadName !== null && !existing.some((d) => d.title === s.title),
  );
  let tempDir: string | null = null;
  try {
    if (missingUploads.length > 0) {
      await app.open(`/knowledge/${baseId}`);
      const input = b.locator('input[aria-label="选择要上传的文件"]');
      await input.waitFor({ state: 'attached' });
      tempDir = await mkdtemp(join(tmpdir(), `${DATASET_ID}-knowledge-upload-`));
      const paths: string[] = [];
      for (const s of missingUploads) {
        const target = join(tempDir, must(s.uploadName, `文档 ${s.key} 缺少上传文件名`));
        if (s.fixture.endsWith('.base64')) {
          await writeFile(target, Buffer.from((await readFix(s.fixture)).trim(), 'base64'));
        } else {
          await copyFile(join(FIXTURE_DIR, s.fixture), target);
        }
        paths.push(target);
      }
      await input.setInputFiles(paths);
    }

    for (const s of DOC_SPECS) {
      const doc = must(
        await poll(
          () => findDoc(b, baseId, s.title),
          (v) => v !== null,
          `文档「${s.title}」出现`,
          12 * 60_000,
          2_000,
        ),
        `文档「${s.title}」没有创建成功`,
      );
      const job = must(
        await poll(
          async () =>
            (await list<Job>(b, '/api/knowledge/jobs', { baseId, documentId: doc.id })).find(
              (j) => j.type === 'ingest',
            ) ?? null,
          (j) => j !== null && TERM_JOB.has(j.status),
          `文档 ${doc.id} 摄取任务`,
          12 * 60_000,
          2_000,
        ),
        `文档 ${doc.id} 没有摄取任务`,
      );
      let cur = await api<KDoc>(b, `/api/knowledge/documents/${enc(doc.id)}`);
      if (s.uploadName === null && job.status === 'succeeded' && cur.status === 'pending') {
        const vers = await list<{
          id: string;
          metadata: Record<string, unknown>;
          isCurrent: boolean;
        }>(b, `/api/knowledge/documents/${enc(doc.id)}/versions`);
        const draft = vers.find((v) => v.metadata.publication === 'draft' && !v.isCurrent);
        if (!draft) gapFail(`手写文档 ${doc.id} 摄取完成但没有可发布的草稿`);
        cur = await api<KDoc>(b, `/api/knowledge/documents/${enc(doc.id)}/publish`, {
          method: 'POST',
          body: { versionId: draft.id, expectedVersionId: null },
        });
      }
      let terminal = TERM_DOC.has(cur.status)
        ? cur
        : await poll(
            () => api<KDoc>(b, `/api/knowledge/documents/${enc(doc.id)}`),
            (v) => TERM_DOC.has(v.status),
            `文档 ${doc.id} 摄取状态`,
            60_000,
            2_000,
          );

      if (s.expectedStatus === 'failed') {
        if (job.status !== 'failed' || terminal.status !== 'failed') {
          gapFail(`文档「${s.title}」job=${job.status} status=${terminal.status}，预期 failed`);
        }
      } else {
        if (job.status !== 'succeeded') {
          gapFail(`文档「${s.title}」job=${job.status}（${job.error ?? '无'}），预期 succeeded`);
        }
        if (s.expectedStatus === 'disabled') {
          if (terminal.status === 'ready') {
            if (m.documents[s.key]?.status === 'disabled') {
              conflict(`文档「${s.title}」被重新启用，构建不会再次停用`);
            }
            terminal = await api<KDoc>(b, `/api/knowledge/documents/${enc(terminal.id)}`, {
              method: 'PATCH',
              body: { status: 'disabled' },
            });
          } else if (terminal.status !== 'disabled') {
            gapFail(`文档「${s.title}」status=${terminal.status}，预期 disabled`);
          }
        } else if (terminal.status !== 'ready') {
          gapFail(`文档「${s.title}」status=${terminal.status}，预期 ready`);
        }
      }

      const patch: { folderId?: string; tags?: string[] } = {};
      if (s.folder !== null) {
        const expFolder = fIds[s.folder];
        if (terminal.folderId === null) patch.folderId = expFolder;
        else if (terminal.folderId !== expFolder)
          conflict(`文档「${s.title}」已被移动到其他文件夹`);
      }
      if (s.tags.length > 0) {
        const missing = s.tags.filter((t) => !terminal.tags.includes(t));
        if (missing.length > 0) {
          if (terminal.tags.length === 0) patch.tags = s.tags;
          else conflict(`文档「${s.title}」标签缺少 ${missing.join('、')}`);
        }
      }
      if (Object.keys(patch).length > 0) {
        terminal = await api<KDoc>(b, `/api/knowledge/documents/${enc(terminal.id)}`, {
          method: 'PATCH',
          body: patch,
        });
      }
      m.documents[s.key] = docRec(s, terminal);
      save(m);
    }
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  }
}

async function ensureManualWiki(
  app: App,
  screen: Screen,
  b: Browser,
  m: KnowledgeManifest,
  baseId: string,
) {
  let page = await findWiki(b, baseId, WIKI_MANUAL.slug);
  const rec = m.wiki.manual;
  if (!page && rec) conflict(`manifest 人工 Wiki ${rec.pageId} 已不存在`);
  if (page && rec && rec.pageId !== page.id) conflict(`人工 Wiki ID 与 manifest 不一致`);
  if (!page) {
    await app.open(`/knowledge/${baseId}?panel=wiki`);
    await screen.getByRole('button', { name: '新建 Wiki 页面' }).tap();
    await b.locator('#wiki-title').fill(WIKI_MANUAL.title);
    await b.locator('#wiki-slug').fill(WIKI_MANUAL.slug);
    await screen.getByRole('dialog').getByRole('button', { name: '创建', exact: true }).tap();
    await screen.getByRole('dialog').waitFor({ state: 'hidden' });
    page = must(
      await poll(
        () => findWiki(b, baseId, WIKI_MANUAL.slug),
        (v) => v !== null,
        `Wiki ${WIKI_MANUAL.slug} 出现`,
        60_000,
        2_000,
      ),
      `Wiki ${WIKI_MANUAL.slug} 未创建`,
    );
  }
  if (page.title !== WIKI_MANUAL.title) conflict(`Wiki ${WIKI_MANUAL.slug} 标题不符`);
  let detail = await getWiki(b, page.id);
  let cur = detail.versions.find((v) => v.id === detail.currentVersionId);
  if (!cur) {
    await app.open(`/knowledge/${baseId}?panel=wiki&page=${enc(page.id)}`);
    await screen.getByRole('button', { name: '编辑正文', exact: true }).tap();
    await b.locator('#knowledge-wiki-markdown').fill(await readFix(WIKI_MANUAL.fixture));
    await screen.getByRole('dialog').getByRole('button', { name: '保存草稿', exact: true }).tap();
    await screen.getByRole('dialog').waitFor({ state: 'hidden' });
    await screen.getByRole('button', { name: '发布此版本' }).first().tap();
    await screen.getByRole('dialog').getByRole('button', { name: '发布', exact: true }).tap();
    await screen.getByRole('dialog').waitFor({ state: 'hidden' });
    detail = await poll(
      () => getWiki(b, page.id),
      (d) => {
        const v = d.versions.find((e) => e.id === d.currentVersionId);
        return v?.generatedBy === 'manual' && v.markdown.includes(PO);
      },
      `Wiki ${page.id} 发布`,
      60_000,
      2_000,
    );
    cur = detail.versions.find((v) => v.id === detail.currentVersionId);
  }
  if (cur?.generatedBy !== 'manual') conflict(`Wiki ${page.id} 当前版本不是人工发布`);
  if (!cur?.markdown.includes(PO) || !cur.markdown.includes(SUPPLIER)) {
    conflict(`Wiki ${page.id} 人工正文已被修改`);
  }
  m.wiki.manual = {
    pageId: detail.id,
    slug: detail.slug,
    title: detail.title,
    status: detail.status,
    currentVersionId: detail.currentVersionId,
    versionId: cur.id,
    generatedBy: cur.generatedBy,
  };
  save(m);
}

async function ensureGeneratedWiki(b: Browser, m: KnowledgeManifest, baseId: string) {
  let page = await findWiki(b, baseId, WIKI_GEN.slug);
  const rec = m.wiki.generated;
  if (!page && rec) conflict(`manifest 生成 Wiki ${rec.pageId} 已不存在`);
  if (page && rec && rec.pageId !== page.id) conflict(`生成 Wiki ID 与 manifest 不一致`);
  if (!page) {
    page = await api<WikiPage>(b, `/api/knowledge/bases/${enc(baseId)}/wiki-pages`, {
      method: 'POST',
      body: { slug: WIKI_GEN.slug, title: WIKI_GEN.title },
    });
    m.wiki.generated = {
      pageId: page.id,
      slug: page.slug,
      title: page.title,
      status: page.status,
      versionId: null,
      sourceChunkIds: [],
      model: null,
      jobId: null,
      jobStatus: null,
    };
    save(m);
  }
  if (page.title !== WIKI_GEN.title) conflict(`Wiki ${WIKI_GEN.slug} 标题不符`);

  const detail = await getWiki(b, page.id);
  const cited = detail.versions.find((v) => v.generatedBy === 'sdk' && v.sourceChunkIds.length > 0);
  if (cited) {
    m.wiki.generated = {
      pageId: detail.id,
      slug: detail.slug,
      title: detail.title,
      status: detail.status,
      versionId: cited.id,
      sourceChunkIds: cited.sourceChunkIds,
      model: cited.model,
      jobId: m.costTasks.wikiGenerate?.jobId ?? null,
      jobStatus: m.costTasks.wikiGenerate?.status ?? null,
    };
    clearGap(m, 'wiki-generate');
    save(m);
    return;
  }
  const empty = detail.versions.find((v) => v.generatedBy === 'sdk');
  if (empty) {
    setGap(m, 'wiki-generate', '已存在真实生成版本但没有引用 chunk；不自动重试', [
      page.id,
      empty.id,
    ]);
    save(m);
    return;
  }

  let task = m.costTasks.wikiGenerate;
  if (task && task.jobId === null) {
    setGap(m, 'wiki-generate', '上次已记录生成请求但未拿到任务 ID，不自动重试', [task.pageId]);
    save(m);
    return;
  }
  if (!task) {
    task = {
      pageId: page.id,
      pageTitle: page.title,
      instruction: WIKI_GEN.instruction,
      status: 'requested',
      jobId: null,
      requestedAt: now(),
      finishedAt: null,
      versionId: null,
      sourceChunkIds: [],
      error: null,
    };
    m.costTasks.wikiGenerate = task;
    save(m);
    const started = await api<{ jobId: string }>(
      b,
      `/api/knowledge/wiki-pages/${enc(page.id)}/generate`,
      { method: 'POST', body: { instruction: WIKI_GEN.instruction } },
    );
    task.jobId = started.jobId;
    task.status = 'queued';
    save(m);
  }
  const job = await waitJob(b, must(task.jobId, 'wikiGenerate 缺少 jobId'));
  const after = await getWiki(b, page.id);
  const ver = after.versions.find((v) => v.generatedBy === 'sdk' && v.sourceChunkIds.length > 0);
  Object.assign(task, {
    status: job.status,
    finishedAt: now(),
    error: job.error,
    versionId: ver?.id ?? null,
    sourceChunkIds: ver?.sourceChunkIds ?? [],
  });
  if (!ver) {
    setGap(
      m,
      'wiki-generate',
      `生成任务 ${job.id} 状态为 ${job.status}，无带引用草稿；不自动重试`,
      [page.id, job.id],
    );
  } else {
    m.wiki.generated = {
      pageId: after.id,
      slug: after.slug,
      title: after.title,
      status: after.status,
      versionId: ver.id,
      sourceChunkIds: ver.sourceChunkIds,
      model: ver.model,
      jobId: job.id,
      jobStatus: job.status,
    };
    clearGap(m, 'wiki-generate');
  }
  save(m);
}

async function ensureFeedSource(b: Browser, m: KnowledgeManifest, baseId: string) {
  let src = findOne(
    (await list<KSource>(b, `/api/knowledge/bases/${enc(baseId)}/sources`)).filter(
      (s) => s.name === SOURCE_NAME,
    ),
    `来源「${SOURCE_NAME}」`,
  );
  let task = m.costTasks.feedSync;
  if (!src && m.feedSource) conflict(`manifest 来源 ${m.feedSource.id} 已不存在`);
  if (m.feedSource?.status === 'paused' && src?.status === 'active') {
    conflict(`来源「${SOURCE_NAME}」在构建暂停后被重新启用`);
  }
  if (src && m.feedSource && m.feedSource.id !== src.id) conflict(`来源 ID 与 manifest 不一致`);
  if (src && task && task.sourceId !== src.id) conflict(`同步任务属于其他来源`);
  if (!src) {
    src = await api<KSource>(b, `/api/knowledge/bases/${enc(baseId)}/sources`, {
      method: 'POST',
      body: {
        type: 'feed',
        name: SOURCE_NAME,
        config: {},
        secrets: {},
        syncCron: null,
        ranges: [{ kind: 'feed', externalId: FEED_URL, ref: null, paths: [], enabled: true }],
      },
    });
  }
  const r = src.ranges[0];
  if (
    src.type !== 'feed' ||
    src.ranges.length !== 1 ||
    !r ||
    r.kind !== 'feed' ||
    r.externalId !== FEED_URL ||
    !r.enabled ||
    src.syncCron !== null ||
    (src.status !== 'active' && src.status !== 'paused')
  ) {
    conflict(`来源「${SOURCE_NAME}」配置或状态异常`);
  }
  m.feedSource = srcRec(src, task);
  save(m);

  if (!task) {
    if (src.status !== 'active') {
      setGap(m, 'feed-sync', '来源已处于 paused，构建不会重新启用', [src.id]);
      save(m);
    } else {
      task = {
        sourceId: src.id,
        status: 'requested',
        jobId: null,
        syncRunId: null,
        requestedAt: now(),
        finishedAt: null,
        error: null,
        runStatus: null,
        stats: null,
        importedDocumentIds: [],
        importedDocuments: [],
      };
      m.costTasks.feedSync = task;
      m.feedSource = srcRec(src, task);
      save(m);
      const started = await api<{ jobId: string; syncRunId: string }>(
        b,
        `/api/knowledge/sources/${enc(src.id)}/sync`,
        { method: 'POST' },
      );
      Object.assign(task, { jobId: started.jobId, syncRunId: started.syncRunId, status: 'queued' });
      m.feedSource = srcRec(src, task);
      save(m);
    }
  }
  if (task?.jobId) {
    const job = await waitJob(b, task.jobId);
    task.status = job.status;
    task.error = job.error;
    task.finishedAt = now();
    if (task.syncRunId) {
      const run = await getSyncRun(b, src.id, task.syncRunId);
      task.runStatus = run.status;
      task.stats = run.stats;
      task.error = task.error ?? run.error;
    }
    if (job.status === 'succeeded') {
      const docs = await list<KDoc>(b, `/api/knowledge/bases/${enc(baseId)}/documents`);
      const imp = docs.filter(
        (d) => d.sourceType === 'feed' && !DOC_SPECS.some((s) => s.title === d.title),
      );
      task.importedDocumentIds = imp.map((d) => d.id);
      task.importedDocuments = imp.map(({ id, title, status }) => ({ id, title, status }));
      clearGap(m, 'feed-sync');
    } else {
      setGap(m, 'feed-sync', `同步任务 ${job.id} 状态为 ${job.status}；不自动重试`, [
        src.id,
        job.id,
        task.syncRunId ?? '',
      ]);
    }
    m.feedSource = srcRec(src, task);
    save(m);
  }
  if (src.status === 'active') {
    src = await api<KSource>(b, `/api/knowledge/sources/${enc(src.id)}`, {
      method: 'PATCH',
      body: { status: 'paused' },
    });
    m.feedSource = srcRec(src, task);
    save(m);
  }
  if (src.status !== 'paused') conflict(`来源最终状态为 ${src.status}，预期 paused`);
}

async function assertDataset(m: KnowledgeManifest, b: Browser, origin: string) {
  chk(
    m.schemaVersion === 1 &&
      m.dataset === DATASET_ID &&
      m.section === 'knowledge' &&
      m.namespace === DATASET_ID &&
      m.displayName === BASE_NAME &&
      m.subject === SUBJECT &&
      m.descriptionMarker === BASE_DESC &&
      m.plan.feedUrl === FEED_URL,
    'manifest 标识不一致',
  );
  chk(parseOrigin(m.source.origin, verifyFail) === origin, `manifest origin 与 ${origin} 不一致`);

  const base = exactlyOne(
    (await list<KB>(b, '/api/knowledge/bases')).filter((x) => x.slug === DATASET_ID),
    `知识库 ${DATASET_ID}`,
  );
  chk(
    m.base?.id === base.id &&
      base.name === BASE_NAME &&
      base.description === BASE_DESC &&
      base.status === 'active' &&
      !base.settings.wikiAutoUpdate &&
      base.embeddingProfileId.trim() !== '' &&
      (base.rerankProfileId === null || base.rerankProfileId.trim() !== ''),
    '知识库属性或 manifest ID 不一致',
  );
  const profiles = await api<ModelProfile[]>(b, '/api/knowledge/model-profiles');
  const emb = profiles.find((p) => p.id === base.embeddingProfileId);
  chk(Boolean(emb && emb.kind === 'embedding' && emb.enabled), 'embedding profile 不可用');

  const folders = await api<Folder[]>(b, `/api/knowledge/bases/${enc(base.id)}/folders`);
  const fIds = {} as Record<FolderKey, string>;
  for (const [k, name] of Object.entries(FOLDERS) as [FolderKey, string][]) {
    const f = exactlyOne(
      folders.filter((x) => x.name === name),
      `文件夹「${name}」`,
    );
    chk(
      f.parentId === null &&
        f.path === `/${name}` &&
        m.folders.find((x) => x.name === name)?.id === f.id,
      `文件夹「${name}」位置或 manifest 不一致`,
    );
    fIds[k] = f.id;
  }
  const tags = await api<{ id: string; name: string }[]>(
    b,
    `/api/knowledge/bases/${enc(base.id)}/tags`,
  );
  for (const name of TAGS) {
    const t = exactlyOne(
      tags.filter((x) => x.name === name),
      `标签「${name}」`,
    );
    chk(m.tags.find((x) => x.name === name)?.id === t.id, `标签「${name}」ID 不一致`);
  }

  const docs = await list<KDoc>(b, `/api/knowledge/bases/${enc(base.id)}/documents`);
  const readyChunks = new Map<string, Chunk>();
  for (const s of DOC_SPECS) {
    const d = exactlyOne(
      docs.filter((x) => x.title === s.title),
      `文档「${s.title}」`,
    );
    chk(
      d.status === s.expectedStatus &&
        m.documents[s.key]?.id === d.id &&
        (s.folder === null || d.folderId === fIds[s.folder]) &&
        s.tags.every((t) => d.tags.includes(t)),
      `文档「${s.title}」状态/文件夹/标签或 manifest 不一致`,
    );
    if (s.expectedStatus === 'failed') continue;
    chk(d.currentVersionId !== null, `文档「${s.title}」无当前版本`);
    const chunks = await list<Chunk>(b, `/api/knowledge/documents/${enc(d.id)}/chunks`);
    chk(chunks.length > 0, `文档「${s.title}」无分块`);
    const text = chunks.map((c) => c.content).join('\n');
    for (const tok of s.requiredText) chk(text.includes(tok), `文档「${s.title}」缺「${tok}」`);
    if (s.key === 'uploadBamboo')
      chk(
        chunks.some((c) => c.kind === 'table'),
        `文档「${s.title}」缺表格分块`,
      );
  }
  for (const d of docs.filter((x) => x.status === 'ready')) {
    for (const c of await list<Chunk>(b, `/api/knowledge/documents/${enc(d.id)}/chunks`)) {
      if (c.enabled) readyChunks.set(c.id, c);
    }
  }

  const failSpec = must(
    DOC_SPECS.find((s) => s.key === 'failedImage'),
    '缺 failedImage',
  );
  const failDoc = exactlyOne(
    docs.filter((x) => x.title === failSpec.title),
    '失败样本',
  );
  const failIngest = (
    await list<Job>(b, '/api/knowledge/jobs', { baseId: base.id, documentId: failDoc.id })
  ).filter((j) => j.type === 'ingest');
  chk(
    failDoc.status === 'failed' &&
      failDoc.currentVersionId === null &&
      !failIngest.some((j) => j.status === 'succeeded'),
    '失败样本状态或任务异常',
  );
  const failJob = exactlyOne(
    failIngest.filter((j) => j.status === 'failed'),
    'failed ingest 任务',
  );
  chk(
    Boolean(failJob.error?.trim()) &&
      m.failedIngestion?.documentId === failDoc.id &&
      m.failedIngestion.jobId === failJob.id,
    '失败样本错误或 manifest 不一致',
  );

  const wikiPages = await list<WikiPage>(b, `/api/knowledge/bases/${enc(base.id)}/wiki-pages`);
  const manPage = exactlyOne(
    wikiPages.filter((p) => p.slug === WIKI_MANUAL.slug),
    `Wiki ${WIKI_MANUAL.slug}`,
  );
  const manDetail = await getWiki(b, manPage.id);
  const manVer = manDetail.versions.find((v) => v.id === manDetail.currentVersionId);
  chk(
    manPage.title === WIKI_MANUAL.title &&
      manPage.status === 'published' &&
      manVer?.generatedBy === 'manual' &&
      manVer.markdown.includes(PO) &&
      manVer.markdown.includes(SUPPLIER) &&
      m.wiki.manual?.pageId === manPage.id &&
      m.wiki.manual.versionId === manVer.id,
    `人工 Wiki ${WIKI_MANUAL.slug} 校验失败`,
  );

  const genPage = exactlyOne(
    wikiPages.filter((p) => p.slug === WIKI_GEN.slug),
    `Wiki ${WIKI_GEN.slug}`,
  );
  const genDetail = await getWiki(b, genPage.id);
  const genVer = genDetail.versions.find(
    (v) => v.generatedBy === 'sdk' && v.sourceChunkIds.length > 0,
  );
  const genGap = m.gaps.find((g) => g.key === 'wiki-generate');
  if (!genVer) {
    verifyFail(`缺少带引用生成 Wiki 草稿${genGap ? `（gap: ${genGap.reason}）` : ''}`);
  }
  chk(
    genPage.title === WIKI_GEN.title &&
      genVer.markdown.trim() !== '' &&
      genVer.sourceChunkIds.every((id) => readyChunks.has(id)) &&
      m.wiki.generated?.pageId === genPage.id &&
      m.wiki.generated.versionId === genVer.id,
    `生成 Wiki ${WIKI_GEN.slug} 校验失败`,
  );

  const src = exactlyOne(
    (await list<KSource>(b, `/api/knowledge/bases/${enc(base.id)}/sources`)).filter(
      (s) => s.name === SOURCE_NAME,
    ),
    `来源「${SOURCE_NAME}」`,
  );
  const r = src.ranges[0];
  chk(
    src.type === 'feed' &&
      src.status === 'paused' &&
      src.syncCron === null &&
      src.ranges.length === 1 &&
      r?.kind === 'feed' &&
      r.externalId === FEED_URL &&
      r.enabled &&
      m.feedSource?.id === src.id &&
      m.feedSource.rangeIds.length === 1 &&
      m.feedSource.rangeIds[0] === r.id,
    'RSS 来源校验失败',
  );
  const sync = m.feedSource?.sync;
  const syncGap = m.gaps.find((g) => g.key === 'feed-sync');
  if (!sync?.jobId) {
    chk(Boolean(syncGap), '来源无同步记录且未声明 feed-sync gap');
  } else {
    const job = await api<Job>(b, `/api/knowledge/jobs/${enc(sync.jobId)}`);
    chk(TERM_JOB.has(job.status), `同步任务 ${job.id} 未终态`);
    if (sync.syncRunId) {
      chk(TERM_JOB.has((await getSyncRun(b, src.id, sync.syncRunId)).status), '同步运行未终态');
    }
    if (job.status !== 'succeeded') chk(Boolean(syncGap), `同步任务失败但未声明 gap`);
  }
  for (const g of m.gaps) chk(g.reason.trim() !== '', `gap「${g.key}」缺少原因`);
}

test('dev data: 青禾知识库（摄取、失败样本、Wiki 发布/生成、RSS 来源）', {
  session: 'admin',
  timeout: 45 * 60_000,
}, async ({ app, screen, browser }) => {
  test.skip(process.env.E2E_DEV_DATA !== '1', '仅 E2E_DEV_DATA=1 时运行');
  await browser.onDialog(async (d) => {
    if (d.type === 'beforeunload') await d.accept();
    else throw new Error(`unexpected ${d.type} dialog: ${d.message}`);
  });
  await app.open('/knowledge');
  const origin = new URL(app.baseUrl ?? (await browser.url())).origin;
  let m = await readManifest<KnowledgeManifest | null>('knowledge', null);
  if (m && parseOrigin(m.source.origin, conflict) !== origin) {
    conflict(`manifest 属于 ${m.source.origin}，当前应用是 ${origin}`);
  }
  m ??= newManifest(origin);
  m.source.origin = origin;
  m.status = 'in_progress';
  save(m);

  const profiles = await api<ModelProfile[]>(browser, '/api/knowledge/model-profiles');
  let profile = profiles.find((p) => p.kind === 'embedding' && p.enabled) ?? null;
  let base = await findBase(browser);
  if (!profile && !base) profile = await ensureLocalEmbedding(browser);
  if (!profile && !base) {
    setGap(m, 'embedding-profile', '没有启用的 embedding profile，无法创建知识库', []);
    m.status = 'blocked';
    save(m);
    gapFail('没有启用的 embedding profile');
  }
  if (m.base && !base) conflict(`manifest 知识库 ${m.base.id} 已不存在`);
  if (!base) {
    if (!profile) gapFail('没有启用的 embedding profile');
    await app.open('/knowledge');
    await screen.getByRole('button', { name: '新建知识库' }).first().tap();
    await browser.locator('#knowledge-name').fill(BASE_NAME);
    await browser.locator('#knowledge-description').fill(BASE_DESC);
    const slug = browser.locator('#knowledge-slug');
    if (!(await slug.isVisible())) {
      await screen.getByRole('button', { name: '高级设置', exact: true }).tap();
    }
    await slug.fill(DATASET_ID);
    if ((await browser.locator('#knowledge-embedding').count()) > 0) {
      await screen.getByRole('combobox', { name: /^Embedding/ }).tap();
      await screen.getByRole('option', profile.name, { exact: true }).tap();
    }
    await screen.getByRole('dialog').getByRole('button', { name: '创建', exact: true }).tap();
    await expect(browser).toHaveURL(/\/knowledge\/kb_/);
    base = must(
      await poll(
        () => findBase(browser),
        (v) => v !== null,
        `知识库 ${DATASET_ID} 出现`,
        60_000,
        2_000,
      ),
      `知识库 ${DATASET_ID} 未创建`,
    );
  } else if (m.base && m.base.id !== base.id) conflict('manifest 知识库 ID 与 API 不一致');
  if (
    base.name !== BASE_NAME ||
    base.description !== BASE_DESC ||
    base.status !== 'active' ||
    base.settings.wikiAutoUpdate
  ) {
    conflict('知识库名称/描述/状态/wikiAutoUpdate 异常');
  }
  m.base = base;
  clearGap(m, 'embedding-profile');
  save(m);

  const fIds = await ensureFoldersAndTags(m, browser, base.id);
  await ensureDocuments(app, screen, browser, m, base.id, fIds);

  const failSpec = must(
    DOC_SPECS.find((s) => s.key === 'failedImage'),
    '缺 failedImage',
  );
  const failDoc = must(await findDoc(browser, base.id, failSpec.title), '缺少失败样本');
  const failJobs = (
    await list<Job>(browser, '/api/knowledge/jobs', { baseId: base.id, documentId: failDoc.id })
  ).filter((j) => j.type === 'ingest');
  chk(
    failDoc.status === 'failed' &&
      failDoc.currentVersionId === null &&
      !failJobs.some((j) => j.status === 'succeeded'),
    '失败样本状态异常',
  );
  const failJob = must(
    failJobs.find((j) => j.status === 'failed'),
    '失败样本无 failed ingest 任务',
  );
  chk(Boolean(failJob.error?.trim()), '失败样本任务缺少错误信息');
  m.failedIngestion = {
    documentId: failDoc.id,
    title: failDoc.title,
    jobId: failJob.id,
    jobStatus: failJob.status,
    attempts: failJob.attempts,
    error: failJob.error ?? '',
  };
  save(m);

  await ensureManualWiki(app, screen, browser, m, base.id);
  await ensureGeneratedWiki(browser, m, base.id);
  await ensureFeedSource(browser, m, base.id);

  m.status = m.gaps.length === 0 ? 'ready' : 'partial';
  save(m);
  await assertDataset(m, browser, origin);
});

test('dev data verify: 青禾知识库只读验收', {
  session: 'admin',
  timeout: 5 * 60_000,
  tags: ['verify'],
}, async ({ app, browser }) => {
  test.skip(process.env.E2E_DEV_DATA_VERIFY !== '1', '仅 E2E_DEV_DATA_VERIFY=1 时运行');
  const m = await readManifest<KnowledgeManifest | null>('knowledge', null);
  if (!m) verifyFail(`缺少 knowledge manifest ${datasetPath('knowledge')}`);
  await app.open('/knowledge');
  await assertDataset(m, browser, new URL(app.baseUrl ?? (await browser.url())).origin);
});
