import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import {
  apiClient,
  type Client,
  dlgBtn,
  fillForm,
  tapBtn,
  uniqueSuffix,
  vis,
} from './support/fixture.js';

const skipUnlessKnowledgeRuntime =
  process.env.E2E_KNOWLEDGE_SEED === '1'
    ? false
    : '需要知识库联调实例：把 E2E_APP_URL 指向该实例并设置 E2E_KNOWLEDGE_SEED=1';
const SEEDED_BASE_NAME = '知识库浏览器联调';
const FIXTURE_FEED_URL = process.env.E2E_KNOWLEDGE_FEED_URL ?? 'http://127.0.0.1:3356/feed.xml';

type KB = { id: string; slug: string; name: string };

const knowledgeTest = test.extend<{
  ws: {
    suffix: string;
    profile: { id: string; name: string };
    track: (slug: string) => void;
    createBase: (slug: string, name: string) => Promise<KB>;
    client: Client;
  };
}>({
  ws: async ({ app, browser }, use) => {
    await app.open('/knowledge');
    const suffix = uniqueSuffix().slice(0, 8);
    const client = apiClient(browser);
    const profiles = await client.get<
      Array<{ id: string; name: string; kind: string; enabled: boolean }>
    >('/api/knowledge/model-profiles');
    const profile = profiles.find((i) => i.kind === 'embedding' && i.enabled);
    if (!profile) throw new Error('知识库联调实例缺少启用的 embedding profile');
    const slugs = new Set<string>();
    const createBase = (slug: string, name: string) => {
      slugs.add(slug);
      return client.post<KB>('/api/knowledge/bases', {
        slug,
        name,
        description: '知识库端到端用例',
        embeddingProfileId: profile.id,
        rerankProfileId: null,
        settings: { chunkTokens: 800, chunkOverlap: 120, wikiAutoUpdate: false },
      });
    };
    try {
      await use({ suffix, profile, track: (s) => slugs.add(s), createBase, client });
    } finally {
      const items = await client.pages<KB>('/api/knowledge/bases?limit=100');
      for (const slug of slugs) {
        const base = items.find((i) => i.slug === slug);
        if (base) await client.del(`/api/knowledge/bases/${base.id}`);
      }
    }
  },
});

test('knowledge tab, document inspector and search highlight read the seeded base', {
  session: 'admin',
  skip: skipUnlessKnowledgeRuntime,
}, async ({ app, screen, browser }) => {
  await app.open('/skills');
  await screen.getByRole('link', '知识库', { exact: true }).tap();
  await expect(browser).toHaveURL(/\/knowledge$/);
  await expect(browser).toHaveTitle('知识库 · PACE');
  await vis(screen.getByRole('heading', { level: 1, name: '知识库' }));
  await expect(screen.getByRole('heading', { level: 1 })).toHaveCount(1);
  await vis(screen.getByText(/共 \d+ 个知识库/));

  await screen.getByRole('link', `查看知识库 ${SEEDED_BASE_NAME}`, { exact: true }).tap();
  await expect(browser).toHaveURL(/\/knowledge\/kb_/);
  await vis(screen.getByRole('heading', { level: 1, name: SEEDED_BASE_NAME }));
  await expect(screen.getByRole('heading', { level: 1 })).toHaveCount(1);
  await expect(browser).toHaveTitle(`${SEEDED_BASE_NAME} · PACE`);

  await tapBtn(screen, 'browser-note');
  const viewer = screen.getByRole('dialog');
  for (const s of ['解析正文', '混合检索', "const scope = 'selected'", '发布检查'])
    await expect(viewer).toContainText(s);
  await vis(viewer.getByText('分块', { exact: true }));
  await tapBtn(screen, '关闭');
  await expect(viewer).not.toBeVisible();

  await screen.getByRole('tab', '检索测试', { exact: true }).tap();
  await screen.getByRole('searchbox', '检索知识库').fill('混合检索');
  await tapBtn(screen, '检索');
  await browser
    .locator('li')
    .filter({ hasText: '混合检索' })
    .first()
    .getByRole('button', '查看原文')
    .tap();
  const quote = screen.getByRole('dialog');
  await expect(quote).toContainText('引用原文');
  await expect(browser.locator('[role="dialog"] mark')).toContainText('混合检索');
  await vis(quote.getByRole('link', '下载原件'));
});

knowledgeTest(
  'knowledge base and source config create through the UI, document enqueue is visible',
  { session: 'admin', skip: skipUnlessKnowledgeRuntime },
  async ({ app, screen, browser, ws }) => {
    const slug = `e2e-kb-${ws.suffix}`;
    const name = `E2E 知识库 ${ws.suffix}`;
    const documentTitle = `E2E 手写文档 ${ws.suffix}`;
    ws.track(slug);

    await app.open('/knowledge');
    await screen.getByRole('button', '新建知识库').first().tap();
    await browser.locator('#knowledge-name').fill(name);
    await tapBtn(screen, '高级设置');
    await browser.locator('#knowledge-slug').fill(slug);
    if ((await browser.locator('#knowledge-embedding').count()) > 0) {
      await screen.getByRole('combobox', /^Embedding/).tap();
      await screen.getByRole('option', ws.profile.name, { exact: true }).tap();
    }
    await tapBtn(screen, '创建');
    await expect(browser).toHaveURL(/\/knowledge\/kb_/);
    await vis(screen.getByRole('heading', { level: 1, name }));
    const baseId = (await browser.url()).split('/').pop() ?? '';
    expect(baseId).toMatch(/^kb_/);

    await screen.getByRole('tab', '来源', { exact: true }).tap();
    await screen.getByRole('button', '新建来源', { exact: true }).first().tap();
    await screen.getByRole('dialog').getByRole('button', { name: /^RSS/ }).tap();
    await fillForm(browser, {
      '#source-name': `E2E Feed ${ws.suffix}`,
      '#source-range-0-external': FIXTURE_FEED_URL,
    });
    await tapBtn(screen, '创建');
    await vis(screen.getByText('来源已创建'));
    await vis(screen.getByText(`E2E Feed ${ws.suffix}`, { exact: true }));

    await ws.client.post(`/api/knowledge/bases/${baseId}/documents/manual`, {
      title: documentTitle,
      content: `# ${documentTitle}\n\n发布前需要评审并备份。`,
      folderId: null,
      tags: [],
    });
    await app.open(`/knowledge/${baseId}`);
    await vis(screen.getByRole('button', documentTitle, { exact: true }));
    await screen.getByRole('tab', '处理记录', { exact: true }).tap();
    await expect(screen.getByRole('table', '知识库任务')).toContainText('文档摄取');
  },
);

knowledgeTest(
  'wiki page edits publish a new manual version in the UI',
  { session: 'admin', skip: skipUnlessKnowledgeRuntime },
  async ({ app, screen, ws }) => {
    const { suffix } = ws;
    const base = await ws.createBase(`e2e-wiki-${suffix}`, `E2E Wiki 知识库 ${suffix}`);
    const page = await ws.client.post<{ id: string }>(
      `/api/knowledge/bases/${base.id}/wiki-pages`,
      { slug: 'release-notes', title: `发布说明 ${suffix}` },
    );

    await app.open(`/knowledge/${base.id}?panel=wiki&page=${page.id}`);
    await vis(screen.getByRole('heading', { level: 1, name: base.name }));
    await vis(screen.getByText('还没有正文', { exact: true }));

    const saveDraft = async (markdown: string) => {
      await tapBtn(screen, '编辑正文');
      const editor = screen.getByRole('dialog');
      await editor.getByLabel('Markdown').fill(markdown);
      await dlgBtn(screen, '保存草稿');
      await vis(screen.getByText('Wiki 草稿已保存，发布后才会上线'));
      await expect(editor).not.toBeVisible();
    };
    const publish = async () => {
      await screen.getByRole('button', '发布此版本', { exact: true }).first().tap();
      await tapBtn(screen, '发布');
    };

    await saveDraft(`# 发布说明 ${suffix}\n\n初始正文 ${suffix}。`);
    await vis(screen.getByText('草稿预览', { exact: true }));
    await vis(screen.getByText(`初始正文 ${suffix}`, { exact: false }));

    await publish();
    await vis(screen.getByText('当前发布', { exact: true }));
    await vis(screen.getByText(`初始正文 ${suffix}`, { exact: false }));

    await saveDraft(`# 发布说明 ${suffix}\n\nUI 修订 ${suffix}。`);
    await vis(screen.getByText(`初始正文 ${suffix}`, { exact: false }));
    await expect(screen.getByText(`UI 修订 ${suffix}`, { exact: false })).toHaveCount(0);

    await publish();
    await vis(screen.getByText(`UI 修订 ${suffix}`, { exact: false }).first());
    await vis(screen.getByText('当前发布', { exact: true }));
    await vis(screen.getByText('人工编辑', { exact: true }).first());
  },
);
