import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import * as ks from './knowledge-specs.js';
import {
  ensureFeedSource,
  ensureFoldersAndTags,
  ensureGeneratedWiki,
  ensureLocalEmbeddingProfile,
  ensureManualWiki,
} from './knowledge-sync.js';
import { assertKnowledgeDataset } from './knowledge-verify.js';
import {
  apiClient,
  type Client,
  type Ctx,
  DATASET_ID,
  datasetPath,
  dlgBtn,
  enc,
  originOf,
  poll2s,
  pollNonNull,
  requireOrigin,
  singleOrNull,
  tapBtn,
} from './lib.js';

const findBase = async (client: Client) =>
  singleOrNull(
    await ks.listAll<ks.KnowledgeBase>(client, '/api/knowledge/bases'),
    (b) => b.slug === DATASET_ID,
    `slug ${DATASET_ID} 重复`,
    ks.conflict,
  );
const findDocByTitle = async (client: Client, baseId: string, title: string) =>
  singleOrNull(
    await ks.listAll<ks.KnowledgeDocument>(client, `/api/knowledge/bases/${enc(baseId)}/documents`),
    (d) => d.title === title,
    `文档「${title}」重复`,
    ks.conflict,
  );

async function ensureDocuments(
  ctx: Ctx,
  m: ks.KnowledgeManifest,
  baseId: string,
  folderIds: Record<ks.FolderKey, string>,
) {
  const { app, screen, browser, client } = ctx;
  const existing = await ks.listAll<ks.KnowledgeDocument>(
    client,
    `/api/knowledge/bases/${enc(baseId)}/documents`,
  );
  for (const s of ks.DOC_SPECS) {
    const found = singleOrNull(
      existing,
      (d) => d.title === s.title,
      `文档「${s.title}」重复`,
      ks.conflict,
    );
    const rec = m.documents[s.key];
    if ((!found && rec) || (found && rec && rec.id !== found.id))
      ks.conflict(`文档「${s.title}」与 manifest 不一致`);
    if (found) {
      m.documents[s.key] = { ...found, expectedStatus: s.expectedStatus };
      ks.saveKnowledgeManifest(m);
    } else if (s.uploadName === null) {
      await app.open(`/knowledge/${baseId}`);
      await tapBtn(screen, '导入');
      await screen.getByRole('menuitem', '手写文档').tap();
      await browser.locator('#knowledge-manual-title').fill(s.title);
      if (s.tags.length > 0)
        await browser.locator('#knowledge-manual-tags').fill(s.tags.join(', '));
      await browser
        .locator('[contenteditable="true"][aria-label="正文（Markdown）"]')
        .fill(await ks.readFixture(s.fixture));
      await dlgBtn(screen, '导入');
      await screen.getByRole('dialog').waitFor({ state: 'hidden' });
    }
  }

  const uploads = ks.DOC_SPECS.filter(
    (s) => s.uploadName !== null && !existing.some((d) => d.title === s.title),
  );
  let uploadTemp: string | null = null;
  try {
    if (uploads.length > 0) {
      await app.open(`/knowledge/${baseId}`);
      const inputEl = browser.locator('input[aria-label="选择要上传的文件"]');
      await inputEl.waitFor({ state: 'attached' });
      uploadTemp = await mkdtemp(join(tmpdir(), `${DATASET_ID}-knowledge-upload-`));
      const paths: string[] = [];
      for (const s of uploads) {
        if (!s.uploadName) throw new Error(`文档 ${s.key} 缺少上传文件名`);
        const target = join(uploadTemp, s.uploadName);
        if (s.fixture.endsWith('.base64'))
          await writeFile(target, Buffer.from((await ks.readFixture(s.fixture)).trim(), 'base64'));
        else await copyFile(ks.fixturePathName(s.fixture), target);
        paths.push(target);
      }
      await inputEl.setInputFiles(paths);
    }

    const docTimeout = 12 * 60_000;
    for (const s of ks.DOC_SPECS) {
      const doc = await pollNonNull(
        `文档「${s.title}」出现`,
        () => findDocByTitle(client, baseId, s.title),
        () => true,
        { timeoutMs: docTimeout, intervalMs: 2_000 },
      );
      const job = await pollNonNull(
        `文档 ${doc.id} 摄取任务`,
        async () =>
          (
            await ks.listAll<ks.Job>(client, '/api/knowledge/jobs', { baseId, documentId: doc.id })
          ).find((j) => j.type === 'ingest') ?? null,
        (v) => ks.TERMINAL_JOB_STATUSES.has(v.status),
        { timeoutMs: docTimeout, intervalMs: 2_000 },
      );
      let cur = await client.get<ks.KnowledgeDocument>(`/api/knowledge/documents/${enc(doc.id)}`);
      if (s.uploadName === null && job.status === 'succeeded' && cur.status === 'pending') {
        const versions = await ks.listAll<{
          id: string;
          metadata: Record<string, unknown>;
          isCurrent: boolean;
        }>(client, `/api/knowledge/documents/${enc(doc.id)}/versions`);
        const draft = versions.find((v) => v.metadata.publication === 'draft' && !v.isCurrent);
        if (!draft) return ks.gapFailure(`手写文档 ${doc.id} 摄取完成但没有可发布的草稿`);
        cur = await client.post<ks.KnowledgeDocument>(
          `/api/knowledge/documents/${enc(doc.id)}/publish`,
          { versionId: draft.id, expectedVersionId: null },
        );
      }
      let term = ks.TERMINAL_DOC_STATUSES.has(cur.status)
        ? cur
        : await poll2s(
            `文档 ${doc.id} 摄取状态`,
            () => client.get<ks.KnowledgeDocument>(`/api/knowledge/documents/${enc(doc.id)}`),
            (v) => ks.TERMINAL_DOC_STATUSES.has(v.status),
          );

      if (s.expectedStatus === 'failed') {
        if (job.status !== 'failed' || term.status !== 'failed')
          ks.gapFailure(`文档「${s.title}」预期 failed，实际 ${job.status}/${term.status}`);
      } else {
        if (job.status !== 'succeeded') ks.gapFailure(`文档「${s.title}」摄取状态 ${job.status}`);
        if (s.expectedStatus === 'disabled' && term.status === 'ready') {
          if (m.documents[s.key]?.status === 'disabled')
            ks.conflict(`文档「${s.title}」被重新启用`);
          term = await client.patch<ks.KnowledgeDocument>(
            `/api/knowledge/documents/${enc(term.id)}`,
            { status: 'disabled' },
          );
        } else if (term.status !== s.expectedStatus)
          ks.gapFailure(`文档「${s.title}」状态为 ${term.status}`);
      }

      const patch: { folderId?: string; tags?: string[] } = {};
      if (s.folder !== null) {
        if (term.folderId === null) patch.folderId = folderIds[s.folder];
        else if (term.folderId !== folderIds[s.folder])
          ks.conflict(`文档「${s.title}」已被移动到其他文件夹`);
      }
      if (s.tags.length > 0 && s.tags.some((t) => !term.tags.includes(t))) {
        if (term.tags.length === 0) patch.tags = s.tags;
        else ks.conflict(`文档「${s.title}」的标签已被修改`);
      }
      if (Object.keys(patch).length > 0)
        term = await client.patch<ks.KnowledgeDocument>(
          `/api/knowledge/documents/${enc(term.id)}`,
          patch,
        );
      m.documents[s.key] = { ...term, expectedStatus: s.expectedStatus };
      ks.saveKnowledgeManifest(m);
    }
  } finally {
    if (uploadTemp !== null) await rm(uploadTemp, { recursive: true, force: true });
  }
}

test('dev data: 青禾知识库（摄取、失败样本、Wiki 发布/生成、RSS 来源）', {
  session: 'admin',
  timeout: 45 * 60_000,
}, async ({ app, screen, browser }) => {
  test.skip(
    process.env.E2E_DEV_DATA !== '1',
    '专用数据构建用例：仅 E2E_DEV_DATA=1 时运行，普通回归不执行',
  );
  await browser.onDialog(async (d) => {
    if (d.type === 'beforeunload') await d.accept();
    else throw new Error(`unexpected ${d.type} dialog: ${d.message}`);
  });

  await app.open('/knowledge');
  const client = apiClient(browser);
  const ctx: Ctx = { app, screen, browser, client };
  const origin = await requireOrigin(app, browser);
  let m = await ks.loadKnowledgeManifest();
  if (m && originOf(m.source.origin) !== origin)
    ks.conflict(`manifest 属于 ${m.source.origin}，当前应用是 ${origin}`);
  m ??= ks.newKnowledgeManifest(origin);
  ks.assertManifestIdentity(m);
  m.source.origin = origin;
  m.status = 'in_progress';
  ks.saveKnowledgeManifest(m);

  let profile =
    (await client.get<ks.ModelProfile[]>('/api/knowledge/model-profiles')).find(
      (p) => p.kind === 'embedding' && p.enabled,
    ) ?? null;
  let base = await findBase(client);
  if (!profile && !base) profile = await ensureLocalEmbeddingProfile(client);
  if (!profile && !base) {
    ks.setGap(m, 'embedding-profile', '没有启用的 embedding profile，无法创建知识库；未伪造 ready');
    m.status = 'blocked';
    ks.saveKnowledgeManifest(m);
    return ks.gapFailure('没有启用的 embedding profile');
  }
  if (m.base && !base) return ks.conflict(`manifest 记录的知识库 ${m.base.id} 已不存在`);
  if (!base) {
    if (!profile) return ks.gapFailure('没有启用的 embedding profile');
    await app.open('/knowledge');
    await screen.getByRole('button', { name: '新建知识库' }).first().tap();
    await browser.locator('#knowledge-name').fill(ks.BASE_NAME);
    await browser.locator('#knowledge-description').fill(ks.BASE_DESCRIPTION);
    const slugInput = browser.locator('#knowledge-slug');
    if (!(await slugInput.isVisible())) await tapBtn(screen, '高级设置');
    await slugInput.fill(DATASET_ID);
    if ((await browser.locator('#knowledge-embedding').count()) > 0) {
      await screen.getByRole('combobox', { name: /^Embedding/ }).tap();
      await screen.getByRole('option', profile.name, { exact: true }).tap();
    }
    await dlgBtn(screen, '创建');
    await expect(browser).toHaveURL(/\/knowledge\/kb_/);
    base = await pollNonNull(
      `知识库 ${DATASET_ID} 出现`,
      () => findBase(client),
      () => true,
      { timeoutMs: 60_000, intervalMs: 2_000 },
    );
  } else if (m.base && m.base.id !== base.id) ks.conflict('知识库 ID 与 manifest 不一致');
  if (
    base.name !== ks.BASE_NAME ||
    base.description !== ks.BASE_DESCRIPTION ||
    base.status !== 'active' ||
    base.settings.wikiAutoUpdate
  )
    ks.conflict('知识库核心属性已被修改');
  m.base = base;
  ks.setGap(m, 'embedding-profile', null);
  ks.saveKnowledgeManifest(m);

  const folderIds = await ensureFoldersAndTags(m, client, base.id);
  ks.saveKnowledgeManifest(m);
  await ensureDocuments(ctx, m, base.id, folderIds);

  const failedSpec = ks.required(
    ks.DOC_SPECS.find((s) => s.key === 'failedImage'),
    '缺少 failedImage 规格',
  );
  const failedDoc = ks.required(
    await findDocByTitle(client, base.id, failedSpec.title),
    '缺少失败样本',
  );
  const failedJob = ks.required(
    (
      await ks.listAll<ks.Job>(client, '/api/knowledge/jobs', {
        baseId: base.id,
        documentId: failedDoc.id,
      })
    ).find((j) => j.type === 'ingest' && j.status === 'failed'),
    `失败样本「${failedSpec.title}」没有 failed ingest 任务`,
  );
  m.failedIngestion = {
    documentId: failedDoc.id,
    title: failedDoc.title,
    jobId: failedJob.id,
    jobStatus: failedJob.status,
    attempts: failedJob.attempts,
    error: ks.required(failedJob.error, 'failed 任务缺少错误信息'),
  };
  ks.saveKnowledgeManifest(m);

  await ensureManualWiki(ctx, m, base.id);
  await ensureGeneratedWiki(client, m, base.id);
  await ensureFeedSource(client, m, base.id);

  m.status = m.gaps.length === 0 ? 'ready' : 'partial';
  ks.saveKnowledgeManifest(m);
  await assertKnowledgeDataset(m, client, origin);
});

test('dev data verify: 青禾知识库只读验收', {
  session: 'admin',
  timeout: 5 * 60_000,
  tags: ['verify'],
}, async ({ app, browser }) => {
  test.skip(
    process.env.E2E_DEV_DATA !== '1',
    '专用数据只读验收：仅 E2E_DEV_DATA=1 时运行；不触发 embedding/模型/同步',
  );
  const m = await ks.loadKnowledgeManifest();
  if (!m)
    return ks.verification(
      `缺少 knowledge manifest ${datasetPath('knowledge')}；请先执行 bun run dev:data`,
    );
  await app.open('/knowledge');
  await assertKnowledgeDataset(m, apiClient(browser), await requireOrigin(app, browser));
});
