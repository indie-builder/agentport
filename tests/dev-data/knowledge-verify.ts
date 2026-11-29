import * as ks from './knowledge-specs.js';
import { type Client, DATASET_ID, enc, one, originOf } from './lib.js';

const c = (ok: unknown, msg: string) => {
  if (!ok) ks.verification(msg);
};

export async function assertKnowledgeDataset(
  m: ks.KnowledgeManifest,
  client: Client,
  origin: string,
) {
  ks.assertManifestIdentity(m);
  c(
    originOf(m.source.origin) === origin,
    `manifest 来源 ${m.source.origin} 与当前 ${origin} 不一致`,
  );

  const [bases, profiles] = await Promise.all([
    ks.listAll<ks.KnowledgeBase>(client, '/api/knowledge/bases'),
    client.get<ks.ModelProfile[]>('/api/knowledge/model-profiles'),
  ]);
  const base = one(bases, (e) => e.slug === DATASET_ID, `知识库 ${DATASET_ID}`);
  const emb = profiles.find((p) => p.id === base.embeddingProfileId);
  c(
    m.base?.id === base.id &&
      base.name === ks.BASE_NAME &&
      base.description === ks.BASE_DESCRIPTION &&
      base.status === 'active' &&
      !base.settings.wikiAutoUpdate,
    '知识库属性或 ID 异常',
  );
  c(
    base.embeddingProfileId.trim() &&
      (base.rerankProfileId === null || base.rerankProfileId.trim()) &&
      emb?.kind === 'embedding' &&
      emb.enabled,
    `embedding profile ${base.embeddingProfileId} 不可用`,
  );

  const baseUrl = `/api/knowledge/bases/${enc(base.id)}`;
  const [folders, tags, documents, wikiPages, sources] = await Promise.all([
    client.get<Array<{ id: string; parentId: string | null; name: string; path: string }>>(
      `${baseUrl}/folders`,
    ),
    client.get<Array<{ id: string; name: string }>>(`${baseUrl}/tags`),
    ks.listAll<ks.KnowledgeDocument>(client, `${baseUrl}/documents`),
    ks.listAll<ks.WikiPage>(client, `${baseUrl}/wiki-pages`),
    ks.listAll<ks.KnowledgeSource>(client, `${baseUrl}/sources`),
  ]);

  const folderIds = {} as Record<ks.FolderKey, string>;
  for (const [key, name] of Object.entries(ks.FOLDER_NAMES) as Array<[ks.FolderKey, string]>) {
    const f = one(folders, (e) => e.name === name, `文件夹「${name}」`);
    c(
      f.parentId === null &&
        f.path === `/${name}` &&
        m.folders.find((e) => e.name === name)?.id === f.id,
      `文件夹「${name}」位置或 ID 异常`,
    );
    folderIds[key] = f.id;
  }
  for (const name of ks.TAGS) {
    const t = one(tags, (e) => e.name === name, `标签「${name}」`);
    c(m.tags.find((e) => e.name === name)?.id === t.id, `manifest 标签「${name}」ID 不一致`);
  }

  const readyChunks = new Set<string>();
  for (const spec of ks.DOC_SPECS) {
    const doc = one(documents, (e) => e.title === spec.title, `文档「${spec.title}」`);
    c(
      doc.status === spec.expectedStatus && m.documents[spec.key]?.id === doc.id,
      `文档「${spec.title}」状态或 ID 异常`,
    );
    if (spec.folder)
      c(doc.folderId === folderIds[spec.folder], `文档「${spec.title}」不在固定文件夹`);
    for (const tag of spec.tags)
      c(doc.tags.includes(tag), `文档「${spec.title}」缺少标签「${tag}」`);
    if (spec.expectedStatus === 'failed') continue;
    c(doc.currentVersionId !== null, `文档「${spec.title}」没有当前版本`);
    const chunks = await ks.listAll<{
      id: string;
      kind: string;
      content: string;
      enabled: boolean;
    }>(client, `/api/knowledge/documents/${enc(doc.id)}/chunks`);
    c(chunks.length > 0, `文档「${spec.title}」没有分块`);
    const text = chunks.map((x) => x.content).join('\n');
    for (const token of spec.requiredText)
      c(text.includes(token), `文档「${spec.title}」缺少「${token}」`);
    if (spec.key === 'uploadBamboo')
      c(
        chunks.some((x) => x.kind === 'table'),
        `文档「${spec.title}」缺表格分块`,
      );
    if (doc.status === 'ready') for (const x of chunks) if (x.enabled) readyChunks.add(x.id);
  }

  const failedSpec = ks.required(
    ks.DOC_SPECS.find((s) => s.key === 'failedImage'),
    '缺少 failedImage 规格',
  );
  const failedDoc = one(
    documents,
    (e) => e.title === failedSpec.title,
    `失败样本「${failedSpec.title}」`,
  );
  const failedJobs = (
    await ks.listAll<ks.Job>(client, '/api/knowledge/jobs', {
      baseId: base.id,
      documentId: failedDoc.id,
    })
  ).filter((j) => j.type === 'ingest');
  const failedJob = one(failedJobs, (j) => j.status === 'failed', '失败样本 failed ingest 任务');
  c(
    failedDoc.status === 'failed' &&
      failedDoc.currentVersionId === null &&
      !failedJobs.some((j) => j.status === 'succeeded') &&
      Boolean(failedJob.error?.trim()),
    '失败样本状态或任务异常',
  );
  c(
    m.failedIngestion?.documentId === failedDoc.id && m.failedIngestion.jobId === failedJob.id,
    'manifest 失败记录不一致',
  );

  const manualPage = one(
    wikiPages,
    (p) => p.slug === ks.WIKI_MANUAL.slug,
    `Wiki ${ks.WIKI_MANUAL.slug}`,
  );
  const genPage = one(
    wikiPages,
    (p) => p.slug === ks.WIKI_GENERATED.slug,
    `Wiki ${ks.WIKI_GENERATED.slug}`,
  );
  const [manualDetail, genDetail] = await Promise.all([
    client.get<ks.WikiPageDetail>(`/api/knowledge/wiki-pages/${enc(manualPage.id)}?limit=200`),
    client.get<ks.WikiPageDetail>(`/api/knowledge/wiki-pages/${enc(genPage.id)}?limit=200`),
  ]);
  const manualVer = ks.required(
    manualDetail.versions.find((v) => v.id === manualDetail.currentVersionId),
    `Wiki ${ks.WIKI_MANUAL.slug} 当前版本不可读`,
  );
  c(
    manualPage.title === ks.WIKI_MANUAL.title &&
      manualPage.status === 'published' &&
      manualVer.generatedBy === 'manual' &&
      manualVer.markdown.includes(ks.PO_NUMBER) &&
      manualVer.markdown.includes(ks.SUPPLIER),
    '人工 Wiki 异常',
  );
  c(
    m.wiki.manual?.pageId === manualPage.id &&
      m.wiki.manual.versionId === manualVer.id &&
      genPage.title === ks.WIKI_GENERATED.title,
    'Wiki manifest 或标题异常',
  );

  const genVer = genDetail.versions.find(
    (v) => v.generatedBy === 'sdk' && v.sourceChunkIds.length > 0,
  );
  const findGap = (key: string) => m.gaps.find((e) => e.key === key);
  if (!genVer) {
    const g = findGap('wiki-generate');
    return ks.verification(
      `缺少真实生成且带引用的 Wiki 草稿${g ? `（已记录 gap：${g.reason}）` : ''}`,
    );
  }
  c(
    genVer.markdown.trim() && genVer.sourceChunkIds.every((cid) => readyChunks.has(cid)),
    '生成 Wiki 正文或引用无效',
  );
  c(
    m.wiki.generated?.pageId === genPage.id && m.wiki.generated.versionId === genVer.id,
    'manifest 生成 Wiki 不一致',
  );

  const source = one(sources, (e) => e.name === ks.SOURCE_NAME, `来源「${ks.SOURCE_NAME}」`);
  const range = source.ranges.length === 1 ? source.ranges[0] : undefined;
  if (
    source.type !== 'feed' ||
    source.status !== 'paused' ||
    source.syncCron !== null ||
    range?.kind !== 'feed' ||
    range.externalId !== ks.FEED_URL ||
    !range.enabled
  )
    return ks.verification(`来源「${ks.SOURCE_NAME}」配置或状态异常`);
  c(
    m.feedSource?.id === source.id && m.feedSource.rangeIds[0] === range.id,
    'manifest 来源记录不一致',
  );

  const sync = m.feedSource?.sync;
  if (!sync?.jobId) c(findGap('feed-sync'), '来源没有同步记录，也没有声明 feed-sync gap');
  else {
    const job = await client.get<ks.Job>(`/api/knowledge/jobs/${enc(sync.jobId)}`);
    c(ks.TERMINAL_JOB_STATUSES.has(job.status), `来源同步任务 ${job.id} 仍未到终态`);
    if (sync.syncRunId)
      c(
        ks.TERMINAL_JOB_STATUSES.has(
          (await ks.fetchSyncRun(client, source.id, sync.syncRunId)).status,
        ),
        '同步运行未到终态',
      );
    if (job.status !== 'succeeded')
      c(findGap('feed-sync'), `来源同步任务 ${job.id} 失败但未声明 gap`);
  }
  for (const g of m.gaps) c(g.reason.trim(), `gap「${g.key}」缺少原因`);
}
