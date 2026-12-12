import { type Browser, test } from '@e2e-dev/web';
import { type App, expect } from 'e2e';

import { httpClient, type JsonApi, ui } from './support/browser-api.js';

const NO_SEED = '需要知识库联调实例：把 E2E_APP_URL 指向该实例并设置 E2E_KNOWLEDGE_SEED=1';
const [SEEDED, KB] = ['知识库浏览器联调', '/api/knowledge'];
const FEED_URL = process.env.E2E_KNOWLEDGE_FEED_URL ?? 'http://127.0.0.1:3356/feed.xml';
const OPT = { session: 'admin' as const, skip: process.env.E2E_KNOWLEDGE_SEED === '1' ? false : NO_SEED };
type Base = Record<'id' | 'slug' | 'name', string>;
type Prof = { id: string; name: string; kind: string; enabled: boolean };
type Ws = {
  s: string;
  prof: string;
  track: (k: string) => void;
  mkBase: (s: string, n: string) => Promise<Base>;
  post: JsonApi['post'];
};

async function withKb(app: App, browser: Browser, fn: (ws: Ws) => Promise<void>) {
  const baseUrl = (process.env.E2E_APP_URL ?? app.baseUrl)?.replace(/\/+$/, '');
  if (!baseUrl) throw new Error('E2E_APP_URL is required for knowledge fixtures');
  const cookie = (await browser.cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
  const api = httpClient(() => baseUrl).as(() => cookie);
  const prof = (await api.get<Prof[]>(`${KB}/model-profiles`)).find((p) => p.kind === 'embedding' && p.enabled);
  if (!prof) throw new Error('知识库联调实例缺少启用的 embedding profile');
  const [slugs, s] = [new Set<string>(), crypto.randomUUID().slice(0, 8)];
  const cfg = { chunkTokens: 800, chunkOverlap: 120, wikiAutoUpdate: false };
  const def = { description: '知识库端到端用例', embeddingProfileId: prof.id, rerankProfileId: null, settings: cfg };
  const mkBase = (slug: string, name: string) => {
    slugs.add(slug);
    return api.post<Base>(`${KB}/bases`, { slug, name, ...def });
  };
  try {
    await fn({ s, prof: prof.name, track: (k) => slugs.add(k), mkBase, post: api.post });
  } finally {
    for (const slug of slugs) {
      const b = (await api.get<{ items: Base[] }>(`${KB}/bases?limit=100`)).items.find((x) => x.slug === slug);
      if (b) await api.del(`${KB}/bases/${b.id}`, [200, 204]);
    }
  }
}

const T1 = 'knowledge tab, document inspector and search highlight read the seeded base';
test(T1, OPT, async ({ app, screen, browser }) => {
  const u = ui(screen);
  const go = async (link: string, re: RegExp, h: string) => {
    await u.link(link).tap();
    await expect(browser).toHaveURL(re);
    await expect(browser).toHaveTitle(`${h} · PACE`);
    await u.vis(u.h1(h));
    await expect(u.h1()).toHaveCount(1);
  };
  await app.open('/skills');
  await go('知识库', /\/knowledge$/, '知识库');
  await u.see(/共 \d+ 个知识库/);
  await go(`查看知识库 ${SEEDED}`, /\/knowledge\/kb_/, SEEDED);
  await u.tap('browser-note', true);
  const viewer = u.dlg();
  for (const t of ['解析正文', '混合检索', "const scope = 'selected'", '发布检查'])
    await expect(viewer).toContainText(t);
  await u.vis(viewer.getByText('分块', { exact: true }));
  await u.tap('关闭', true);
  await expect(viewer).not.toBeVisible();
  await u.tapTab('检索测试');
  await screen.getByRole('searchbox', '检索知识库').fill('混合检索');
  await u.tap('检索', true);
  await browser.locator('li').filter({ hasText: '混合检索' }).first().getByRole('button', '查看原文').tap();
  const quote = u.dlg();
  await expect(quote).toContainText('引用原文');
  await expect(browser.locator('[role="dialog"] mark')).toContainText('混合检索');
  await u.vis(quote.getByRole('link', '下载原件'));
});

const T2 = 'knowledge base and source config create through the UI, document enqueue is visible';
test(T2, OPT, ({ app, screen, browser }) =>
  withKb(app, browser, async (ws) => {
    const [u, slug, name, doc] = [ui(screen, browser), `e2e-kb-${ws.s}`, `E2E 知识库 ${ws.s}`, `E2E 手写文档 ${ws.s}`];
    ws.track(slug);
    await app.open('/knowledge');
    await u.tap1('新建知识库');
    await u.fill({ '#knowledge-name': name });
    await u.tap('高级设置', true);
    await u.fill({ '#knowledge-slug': slug });
    if ((await browser.locator('#knowledge-embedding').count()) > 0) {
      await screen.getByRole('combobox', /^Embedding/).tap();
      await screen.getByRole('option', ws.prof, { exact: true }).tap();
    }
    await u.tap('创建', true);
    await expect(browser).toHaveURL(/\/knowledge\/kb_/);
    await u.vis(u.h1(name));
    const baseId = (await browser.url()).split('/').pop() ?? '';
    expect(baseId).toMatch(/^kb_/);
    await u.tapTab('来源');
    await u.tap1('新建来源', true);
    await u.dlg().getByRole('button', { name: /^RSS/ }).tap();
    await u.fill({ '#source-name': `E2E Feed ${ws.s}`, '#source-range-0-external': FEED_URL });
    await u.tapSee('创建', '来源已创建', true);
    await u.see(`E2E Feed ${ws.s}`, true);
    const docBody = { title: doc, content: `# ${doc}\n\n发布前需要评审并备份。`, folderId: null, tags: [] };
    await ws.post(`${KB}/bases/${baseId}/documents/manual`, docBody);
    await app.open(`/knowledge/${baseId}`);
    await u.vis(u.btn(doc, true));
    await u.tapTab('处理记录');
    await expect(screen.getByRole('table', '知识库任务')).toContainText('文档摄取');
  }),
);

test('wiki page edits publish a new manual version in the UI', OPT, ({ app, screen, browser }) =>
  withKb(app, browser, async (ws) => {
    const [s, u] = [ws.s, ui(screen)];
    const base = await ws.mkBase(`e2e-wiki-${s}`, `E2E Wiki 知识库 ${s}`);
    const pBody = { slug: 'release-notes', title: `发布说明 ${s}` };
    const page = await ws.post<{ id: string }>(`${KB}/bases/${base.id}/wiki-pages`, pBody);
    const editPub = async (md: string, pre: () => Promise<void>) => {
      await u.tap('编辑正文', true);
      const d = u.dlg();
      await d.getByLabel('Markdown').fill(md);
      await u.tapSee('保存草稿', 'Wiki 草稿已保存，发布后才会上线', true);
      await expect(d).not.toBeVisible();
      await pre();
      await u.tap1('发布此版本', true);
      await u.tap('发布', true);
    };
    await app.open(`/knowledge/${base.id}?panel=wiki&page=${page.id}`);
    await u.visAll([u.h1(base.name), u.txt('还没有正文', true)]);
    await editPub(`# 发布说明 ${s}\n\n初始正文 ${s}。`, () => u.seeAll(['草稿预览', [`初始正文 ${s}`, false]]));
    await u.seeAll(['当前发布', [`初始正文 ${s}`, false]]);
    const pre2 = async () => {
      await u.see(`初始正文 ${s}`, false);
      await expect(u.txt(`UI 修订 ${s}`, false)).toHaveCount(0);
    };
    await editPub(`# 发布说明 ${s}\n\nUI 修订 ${s}。`, pre2);
    await u.visAll([u.txt(`UI 修订 ${s}`, false).first(), u.txt('当前发布', true), u.txt('人工编辑', true).first()]);
  }),
);
