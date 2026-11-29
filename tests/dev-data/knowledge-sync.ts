import * as ks from './knowledge-specs.js';
import { type Ctx, dlgBtn, enc, poll2s, singleOrNull, tapBtn } from './lib.js';

export async function ensureLocalEmbeddingProfile(
  client: Ctx['client'],
): Promise<ks.ModelProfile | null> {
  const endpointUrl = process.env.E2E_EMBEDDING_URL?.trim();
  if (!endpointUrl) return null;
  const target = {
    endpointUrl,
    model: process.env.E2E_EMBEDDING_MODEL?.trim() || 'local-deterministic',
    embeddingProtocol: 'openai',
    imageInputEnabled: false,
    enabled: true,
  } as const;
  const ex = (await client.get<ks.ModelProfile[]>('/api/knowledge/model-profiles')).find(
    (p) => p.kind === 'embedding' && p.name === ks.LOCAL_EMBEDDING_PROFILE_NAME,
  );
  return ex
    ? client.patch(`/api/knowledge/model-profiles/${enc(ex.id)}`, target)
    : client.post('/api/knowledge/model-profiles', {
        kind: 'embedding',
        name: ks.LOCAL_EMBEDDING_PROFILE_NAME,
        ...target,
      });
}

export async function ensureFoldersAndTags(
  m: ks.KnowledgeManifest,
  client: Ctx['client'],
  baseId: string,
) {
  const baseUrl = `/api/knowledge/bases/${enc(baseId)}`;
  const [folders, tags] = await Promise.all([
    client.get<Array<{ id: string; parentId: string | null; name: string; path: string }>>(
      `${baseUrl}/folders`,
    ),
    client.get<Array<{ id: string; name: string }>>(`${baseUrl}/tags`),
  ]);
  const folderIds = {} as Record<ks.FolderKey, string>;
  m.folders = await Promise.all(
    (Object.entries(ks.FOLDER_NAMES) as Array<[ks.FolderKey, string]>).map(async ([key, name]) => {
      const recId = m.folders.find((e) => e.key === key)?.id;
      let f = singleOrNull(folders, (x) => x.name === name, `文件夹「${name}」重复`, ks.conflict);
      if (!f)
        f = recId
          ? ks.conflict(`文件夹 ${name} 已不存在`)
          : await client.post<(typeof folders)[number]>(`${baseUrl}/folders`, {
              parentId: null,
              name,
            });
      else if (f.parentId !== null || f.path !== `/${name}` || (recId && recId !== f.id))
        ks.conflict(`文件夹「${name}」异常`);
      folderIds[key] = f.id;
      return { key, id: f.id, name: f.name, path: f.path };
    }),
  );
  m.tags = await Promise.all(
    ks.TAGS.map(async (name) => {
      const recId = m.tags.find((e) => e.name === name)?.id;
      let t = singleOrNull(tags, (x) => x.name === name, `标签「${name}」重复`, ks.conflict);
      if (!t)
        t = recId
          ? ks.conflict(`标签 ${name} 已不存在`)
          : await client.post<(typeof tags)[number]>(`${baseUrl}/tags`, { name });
      else if (recId && recId !== t.id) ks.conflict(`标签「${name}」ID 不一致`);
      return { name, id: t.id };
    }),
  );
  return folderIds;
}

async function findWiki(
  client: Ctx['client'],
  baseId: string,
  slug: string,
  title: string,
  recId: string | undefined,
  label: string,
) {
  const page = singleOrNull(
    await ks.listAll<ks.WikiPage>(client, `/api/knowledge/bases/${enc(baseId)}/wiki-pages`),
    (p) => p.slug === slug,
    `Wiki ${slug} 重复`,
    ks.conflict,
  );
  if (!page && recId) return ks.conflict(`manifest ${label} Wiki 已不存在`);
  if (page && ((recId && recId !== page.id) || page.title !== title))
    ks.conflict(`${label} Wiki ID 或标题异常`);
  return page;
}

export async function ensureGeneratedWiki(
  client: Ctx['client'],
  m: ks.KnowledgeManifest,
  baseId: string,
) {
  const save = () => ks.saveKnowledgeManifest(m);
  const gap = (reason: string, ev: string[]) => {
    ks.setGap(m, 'wiki-generate', reason, ev);
    save();
  };
  const pageUrl = (id: string) => `/api/knowledge/wiki-pages/${enc(id)}?limit=200`;
  const saveGen = (
    p: ks.WikiPage,
    v: ks.WikiPageDetail['versions'][number] | null,
    jobId: string | null,
    jobStatus: string | null,
  ) => {
    m.wiki.generated = {
      pageId: p.id,
      slug: p.slug,
      title: p.title,
      status: p.status,
      versionId: v?.id ?? null,
      sourceChunkIds: v?.sourceChunkIds ?? [],
      model: v?.model ?? null,
      jobId,
      jobStatus,
    };
    save();
  };

  let page = await findWiki(
    client,
    baseId,
    ks.WIKI_GENERATED.slug,
    ks.WIKI_GENERATED.title,
    m.wiki.generated?.pageId,
    '生成',
  );
  if (!page) {
    page = await client.post<ks.WikiPage>(`/api/knowledge/bases/${enc(baseId)}/wiki-pages`, {
      slug: ks.WIKI_GENERATED.slug,
      title: ks.WIKI_GENERATED.title,
    });
    saveGen(page, null, null, null);
  }
  const detail = await client.get<ks.WikiPageDetail>(pageUrl(page.id));
  const gen = detail.versions.find((v) => v.generatedBy === 'sdk' && v.sourceChunkIds.length > 0);
  if (gen) {
    ks.setGap(m, 'wiki-generate', null);
    return saveGen(
      detail,
      gen,
      m.costTasks.wikiGenerate?.jobId ?? null,
      m.costTasks.wikiGenerate?.status ?? null,
    );
  }
  const empty = detail.versions.find((v) => v.generatedBy === 'sdk');
  if (empty) return gap('已存在真实生成版本但没有引用 chunk；不自动重试', [page.id, empty.id]);
  let task = m.costTasks.wikiGenerate;
  if (task && !task.jobId)
    return gap('上次已记录生成请求但未拿到任务 ID；不自动重试', [task.pageId]);
  if (!task) {
    task = {
      pageId: page.id,
      status: 'requested',
      jobId: null,
      versionId: null,
      sourceChunkIds: [],
      error: null,
    };
    m.costTasks.wikiGenerate = task;
    save();
    const { jobId } = await client.post<{ jobId: string }>(
      `/api/knowledge/wiki-pages/${enc(page.id)}/generate`,
      { instruction: ks.WIKI_GENERATED.instruction },
    );
    Object.assign(task, { jobId, status: 'queued' });
    save();
  }
  const job = await ks.waitJob(client, ks.required(task.jobId, '缺少 Wiki 生成 jobId'));
  const after = await client.get<ks.WikiPageDetail>(pageUrl(page.id));
  const ver =
    after.versions.find((e) => e.generatedBy === 'sdk' && e.sourceChunkIds.length > 0) ?? null;
  Object.assign(task, {
    status: job.status,
    error: job.error,
    versionId: ver?.id ?? null,
    sourceChunkIds: ver?.sourceChunkIds ?? [],
  });
  if (!ver)
    return gap(`生成任务 ${job.id} 状态为 ${job.status}，没有产生带引用的草稿；不自动重试`, [
      page.id,
      job.id,
    ]);
  ks.setGap(m, 'wiki-generate', null);
  saveGen(after, ver, job.id, job.status);
}

export async function ensureFeedSource(
  client: Ctx['client'],
  m: ks.KnowledgeManifest,
  baseId: string,
) {
  let source = singleOrNull(
    await ks.listAll<ks.KnowledgeSource>(client, `/api/knowledge/bases/${enc(baseId)}/sources`),
    (s) => s.name === ks.SOURCE_NAME,
    `来源「${ks.SOURCE_NAME}」重复`,
    ks.conflict,
  );
  if (!source && m.feedSource)
    return ks.conflict(`manifest 记录的来源 ${m.feedSource.id} 已不存在`);
  if (m.feedSource?.status === 'paused' && source?.status === 'active')
    ks.conflict('来源在暂停后被重新启用');
  if (source && m.feedSource && m.feedSource.id !== source.id) ks.conflict('同名来源 ID 不一致');
  let task = m.costTasks.feedSync;
  if (source && task && task.sourceId !== source.id) ks.conflict('同步任务属于其他来源');
  source ??= await client.post<ks.KnowledgeSource>(`/api/knowledge/bases/${enc(baseId)}/sources`, {
    type: 'feed',
    name: ks.SOURCE_NAME,
    config: {},
    secrets: {},
    syncCron: null,
    ranges: [{ kind: 'feed', externalId: ks.FEED_URL, ref: null, paths: [], enabled: true }],
  });
  const r = source.ranges.length === 1 ? source.ranges[0] : undefined;
  if (
    source.type !== 'feed' ||
    r?.kind !== 'feed' ||
    r.externalId !== ks.FEED_URL ||
    !r.enabled ||
    source.syncCron !== null ||
    (source.status !== 'active' && source.status !== 'paused')
  )
    ks.conflict(`来源「${ks.SOURCE_NAME}」配置已偏离数据集定义`);

  const saveSrc = (s: ks.KnowledgeSource, sync: ks.KnowledgeManifest['costTasks']['feedSync']) => {
    m.feedSource = { ...s, rangeIds: s.ranges.map((x) => x.id), sync };
    ks.saveKnowledgeManifest(m);
  };
  saveSrc(source, task);
  if (!task) {
    if (source.status !== 'active') {
      ks.setGap(m, 'feed-sync', '来源已处于 paused，构建不会重新启用，因此没有同步记录', [
        source.id,
      ]);
      saveSrc(source, null);
    } else {
      task = {
        sourceId: source.id,
        status: 'requested',
        jobId: null,
        syncRunId: null,
        error: null,
      };
      m.costTasks.feedSync = task;
      saveSrc(source, task);
      const { jobId, syncRunId } = await client.post<{ jobId: string; syncRunId: string }>(
        `/api/knowledge/sources/${enc(source.id)}/sync`,
      );
      Object.assign(task, { jobId, syncRunId, status: 'queued' });
      saveSrc(source, task);
    }
  }
  if (task?.jobId) {
    const job = await ks.waitJob(client, task.jobId);
    const run = task.syncRunId ? await ks.fetchSyncRun(client, source.id, task.syncRunId) : null;
    Object.assign(task, { status: job.status, error: job.error ?? run?.error ?? null });
    if (job.status === 'succeeded') ks.setGap(m, 'feed-sync', null);
    else
      ks.setGap(m, 'feed-sync', `同步任务 ${job.id} 状态为 ${job.status}；不自动重试`, [
        source.id,
        job.id,
        task.syncRunId ?? '',
      ]);
    saveSrc(source, task);
  }
  if (source.status === 'active') {
    source = await client.patch<ks.KnowledgeSource>(`/api/knowledge/sources/${enc(source.id)}`, {
      status: 'paused',
    });
    saveSrc(source, task);
  }
  if (source.status !== 'paused')
    ks.conflict(`来源「${ks.SOURCE_NAME}」最终状态为 ${source.status}，预期 paused`);
}

export async function ensureManualWiki(ctx: Ctx, m: ks.KnowledgeManifest, baseId: string) {
  const { app, screen, browser, client } = ctx;
  let page = await findWiki(
    client,
    baseId,
    ks.WIKI_MANUAL.slug,
    ks.WIKI_MANUAL.title,
    m.wiki.manual?.pageId,
    '人工',
  );
  if (!page) {
    await app.open(`/knowledge/${baseId}?panel=wiki`);
    await tapBtn(screen, '新建 Wiki 页面');
    await browser.locator('#wiki-title').fill(ks.WIKI_MANUAL.title);
    await browser.locator('#wiki-slug').fill(ks.WIKI_MANUAL.slug);
    await dlgBtn(screen, '创建');
    await screen.getByRole('dialog').waitFor({ state: 'hidden' });
    page = ks.required(
      await poll2s(
        `Wiki 页面 ${ks.WIKI_MANUAL.slug} 出现`,
        () =>
          findWiki(client, baseId, ks.WIKI_MANUAL.slug, ks.WIKI_MANUAL.title, undefined, '人工'),
        (v) => v !== null,
      ),
      'Wiki 页面创建后未出现',
    );
  }
  const pageUrl = `/api/knowledge/wiki-pages/${enc(page.id)}?limit=200`;
  let detail = await client.get<ks.WikiPageDetail>(pageUrl);
  let cur = detail.versions.find((v) => v.id === detail.currentVersionId);
  if (!cur) {
    await app.open(`/knowledge/${baseId}?panel=wiki&page=${enc(page.id)}`);
    await tapBtn(screen, '编辑正文');
    await browser
      .locator('#knowledge-wiki-markdown')
      .fill(await ks.readFixture(ks.WIKI_MANUAL.fixture));
    for (const [btn, inDlg] of [
      ['保存草稿', true],
      ['发布此版本', false],
      ['发布', true],
    ] as const) {
      await (inDlg ? dlgBtn(screen, btn) : screen.getByRole('button', { name: btn }).first().tap());
      if (inDlg) await screen.getByRole('dialog').waitFor({ state: 'hidden' });
    }
    detail = await poll2s(
      `Wiki 页面 ${page.id} 人工发布`,
      () => client.get<ks.WikiPageDetail>(pageUrl),
      (v) => {
        const ver = v.versions.find((e) => e.id === v.currentVersionId);
        return ver?.generatedBy === 'manual' && ver.markdown.includes(ks.PO_NUMBER);
      },
    );
    cur = detail.versions.find((v) => v.id === detail.currentVersionId);
  }
  if (
    !cur ||
    !(
      cur.generatedBy === 'manual' &&
      cur.markdown.includes(ks.PO_NUMBER) &&
      cur.markdown.includes(ks.SUPPLIER)
    )
  )
    return ks.conflict(`Wiki 页面 ${page.id} 人工发布或正文异常`);
  m.wiki.manual = {
    pageId: detail.id,
    slug: detail.slug,
    title: detail.title,
    status: detail.status,
    currentVersionId: detail.currentVersionId,
    versionId: cur.id,
    generatedBy: cur.generatedBy,
  };
  ks.saveKnowledgeManifest(m);
}
