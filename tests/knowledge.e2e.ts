import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

const skip =
  process.env.E2E_KNOWLEDGE_SEED === '1'
    ? false
    : '需要知识库联调实例：把 E2E_APP_URL 指向该实例并设置 E2E_KNOWLEDGE_SEED=1';
const SEEDED_BASE = '知识库浏览器联调';
const FEED_URL = process.env.E2E_KNOWLEDGE_FEED_URL ?? 'http://127.0.0.1:3356/feed.xml';

type KB = { id: string; slug: string; name: string };
type WS = {
  suffix: string;
  profile: { id: string; name: string };
  track: (slug: string) => void;
  createBase: (slug: string, name: string) => Promise<KB>;
  api: (path: string, init?: RequestInit) => Promise<Response>;
};

const kTest = test.extend<{ ws: WS }>({
  ws: async ({ app, browser }, use) => {
    const baseUrl = process.env.E2E_APP_URL ?? app.baseUrl;
    if (!baseUrl) throw new Error('E2E_APP_URL is required for knowledge fixtures');
    const cookie = (await browser.cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
    const api = async (path: string, init: RequestInit = {}) => {
      const r = await fetch(new URL(path, baseUrl), {
        ...init,
        headers: { cookie, ...(init.body ? { 'content-type': 'application/json' } : {}) },
      });
      if (!r.ok) throw new Error(`${init.method ?? 'GET'} ${path} -> ${r.status}`);
      return r;
    };
    const suffix = crypto.randomUUID().slice(0, 8);
    const profiles = (await (await api('/api/knowledge/model-profiles')).json()) as {
      id: string;
      name: string;
      kind: string;
      enabled: boolean;
    }[];
    const profile = profiles.find((p) => p.kind === 'embedding' && p.enabled);
    if (!profile) throw new Error('知识库联调实例缺少启用的 embedding profile');
    const slugs = new Set<string>();
    const createBase = async (slug: string, name: string) => {
      slugs.add(slug);
      return (await (
        await api('/api/knowledge/bases', {
          method: 'POST',
          body: JSON.stringify({
            slug,
            name,
            description: '知识库端到端用例',
            embeddingProfileId: profile.id,
            rerankProfileId: null,
            settings: { chunkTokens: 800, chunkOverlap: 120, wikiAutoUpdate: false },
          }),
        })
      ).json()) as KB;
    };
    try {
      await use({ suffix, profile, track: (s) => slugs.add(s), createBase, api });
    } finally {
      for (const slug of slugs) {
        const list = (await (await api('/api/knowledge/bases?limit=100')).json()) as {
          items: KB[];
        };
        const base = list.items.find((x) => x.slug === slug);
        if (base) await api(`/api/knowledge/bases/${base.id}`, { method: 'DELETE' });
      }
    }
  },
});

test(
  'knowledge tab, document inspector and search highlight read the seeded base',
  {
    session: 'admin',
    skip,
  },
  async ({ app, screen, browser }) => {
    await app.open('/skills');
    await screen.getByRole('link', '知识库', { exact: true }).tap();
    await expect(browser).toHaveURL(/\/knowledge$/);
    await expect(browser).toHaveTitle('知识库 · PACE');
    await expect(screen.getByRole('heading', { level: 1, name: '知识库' })).toBeVisible();
    await expect(screen.getByRole('heading', { level: 1 })).toHaveCount(1);
    await expect(screen.getByText(/共 \d+ 个知识库/)).toBeVisible();

    await screen.getByRole('link', `查看知识库 ${SEEDED_BASE}`, { exact: true }).tap();
    await expect(browser).toHaveURL(/\/knowledge\/kb_/);
    await expect(screen.getByRole('heading', { level: 1, name: SEEDED_BASE })).toBeVisible();
    await expect(screen.getByRole('heading', { level: 1 })).toHaveCount(1);
    await expect(browser).toHaveTitle(`${SEEDED_BASE} · PACE`);

    await screen.getByRole('button', 'browser-note', { exact: true }).tap();
    const viewer = screen.getByRole('dialog');
    for (const t of ['解析正文', '混合检索', "const scope = 'selected'", '发布检查']) {
      await expect(viewer).toContainText(t);
    }
    await expect(viewer.getByText('分块', { exact: true })).toBeVisible();
    await screen.getByRole('button', '关闭', { exact: true }).tap();
    await expect(viewer).not.toBeVisible();

    await screen.getByRole('tab', '检索测试', { exact: true }).tap();
    await screen.getByRole('searchbox', '检索知识库').fill('混合检索');
    await screen.getByRole('button', '检索', { exact: true }).tap();
    await browser.locator('li').filter({ hasText: '混合检索' }).first().getByRole('button', '查看原文').tap();
    const quote = screen.getByRole('dialog');
    await expect(quote).toContainText('引用原文');
    await expect(browser.locator('[role="dialog"] mark')).toContainText('混合检索');
    await expect(quote.getByRole('link', '下载原件')).toBeVisible();
  },
);

kTest(
  'knowledge base and source config create through the UI, document enqueue is visible',
  { session: 'admin', skip },
  async ({ app, screen, browser, ws }) => {
    const slug = `e2e-kb-${ws.suffix}`;
    const name = `E2E 知识库 ${ws.suffix}`;
    const docTitle = `E2E 手写文档 ${ws.suffix}`;
    ws.track(slug);

    await app.open('/knowledge');
    await screen.getByRole('button', '新建知识库').first().tap();
    await browser.locator('#knowledge-name').fill(name);
    await screen.getByRole('button', '高级设置', { exact: true }).tap();
    await browser.locator('#knowledge-slug').fill(slug);
    if ((await browser.locator('#knowledge-embedding').count()) > 0) {
      await screen.getByRole('combobox', /^Embedding/).tap();
      await screen.getByRole('option', ws.profile.name, { exact: true }).tap();
    }
    await screen.getByRole('button', '创建', { exact: true }).tap();
    await expect(browser).toHaveURL(/\/knowledge\/kb_/);
    await expect(screen.getByRole('heading', { level: 1, name })).toBeVisible();
    const baseId = (await browser.url()).split('/').pop() ?? '';
    expect(baseId).toMatch(/^kb_/);

    await screen.getByRole('tab', '来源', { exact: true }).tap();
    await screen.getByRole('button', '新建来源', { exact: true }).first().tap();
    await screen.getByRole('dialog').getByRole('button', { name: /^RSS/ }).tap();
    await browser.locator('#source-name').fill(`E2E Feed ${ws.suffix}`);
    await browser.locator('#source-range-0-external').fill(FEED_URL);
    await screen.getByRole('button', '创建', { exact: true }).tap();
    await expect(screen.getByText('来源已创建')).toBeVisible();
    await expect(screen.getByText(`E2E Feed ${ws.suffix}`, { exact: true })).toBeVisible();

    await ws.api(`/api/knowledge/bases/${baseId}/documents/manual`, {
      method: 'POST',
      body: JSON.stringify({
        title: docTitle,
        content: `# ${docTitle}\n\n发布前需要评审并备份。`,
        folderId: null,
        tags: [],
      }),
    });
    await app.open(`/knowledge/${baseId}`);
    await expect(screen.getByRole('button', docTitle, { exact: true })).toBeVisible();
    await screen.getByRole('tab', '处理记录', { exact: true }).tap();
    await expect(screen.getByRole('table', '知识库任务')).toContainText('文档摄取');
  },
);

kTest(
  'wiki page edits publish a new manual version in the UI',
  { session: 'admin', skip },
  async ({ app, screen, ws }) => {
    const s = ws.suffix;
    const base = await ws.createBase(`e2e-wiki-${s}`, `E2E Wiki 知识库 ${s}`);
    const page = (await (
      await ws.api(`/api/knowledge/bases/${base.id}/wiki-pages`, {
        method: 'POST',
        body: JSON.stringify({ slug: 'release-notes', title: `发布说明 ${s}` }),
      })
    ).json()) as { id: string };

    await app.open(`/knowledge/${base.id}?panel=wiki&page=${page.id}`);
    await expect(screen.getByRole('heading', { level: 1, name: base.name })).toBeVisible();
    await expect(screen.getByText('还没有正文', { exact: true })).toBeVisible();

    await screen.getByRole('button', '编辑正文', { exact: true }).tap();
    const ed1 = screen.getByRole('dialog');
    await ed1.getByLabel('Markdown').fill(`# 发布说明 ${s}\n\n初始正文 ${s}。`);
    await screen.getByRole('button', '保存草稿', { exact: true }).tap();
    await expect(screen.getByText('Wiki 草稿已保存，发布后才会上线')).toBeVisible();
    await expect(ed1).not.toBeVisible();
    await expect(screen.getByText('草稿预览', { exact: true })).toBeVisible();
    await expect(screen.getByText(`初始正文 ${s}`, { exact: false })).toBeVisible();

    await screen.getByRole('button', '发布此版本', { exact: true }).first().tap();
    await screen.getByRole('button', '发布', { exact: true }).tap();
    await expect(screen.getByText('当前发布', { exact: true })).toBeVisible();
    await expect(screen.getByText(`初始正文 ${s}`, { exact: false })).toBeVisible();

    await screen.getByRole('button', '编辑正文', { exact: true }).tap();
    const ed2 = screen.getByRole('dialog');
    await ed2.getByLabel('Markdown').fill(`# 发布说明 ${s}\n\nUI 修订 ${s}。`);
    await screen.getByRole('button', '保存草稿', { exact: true }).tap();
    await expect(screen.getByText('Wiki 草稿已保存，发布后才会上线')).toBeVisible();
    await expect(ed2).not.toBeVisible();
    await expect(screen.getByText(`初始正文 ${s}`, { exact: false })).toBeVisible();
    await expect(screen.getByText(`UI 修订 ${s}`, { exact: false })).toHaveCount(0);

    await screen.getByRole('button', '发布此版本', { exact: true }).first().tap();
    await screen.getByRole('button', '发布', { exact: true }).tap();
    await expect(screen.getByText(`UI 修订 ${s}`, { exact: false }).first()).toBeVisible();
    await expect(screen.getByText('当前发布', { exact: true })).toBeVisible();
    await expect(screen.getByText('人工编辑', { exact: true }).first()).toBeVisible();
  },
);
