import { type Browser, test } from '@e2e-dev/web';
import { type App, expect, type Screen } from 'e2e';

import {
  api,
  apiAllPages,
  DATASET_ID,
  DatasetApiError,
  enc,
  manifestExists,
  poll,
  readManifest,
  writeManifest,
} from '../support/business-dataset.js';

const ENV_NAME = '【青禾演示】采购运行环境';
const NORMAL_DF = `# syntax=docker/dockerfile:1\nARG RUNTIME_BASE_IMAGE=agentport/sandbox:dev\nFROM \${RUNTIME_BASE_IMAGE}\n\nUSER root\n# ${DATASET_ID}：正常运行版本，复用平台 SANDBOX_IMAGE 基座，不安装额外系统包。\n\nUSER node\nWORKDIR /app\n# ${DATASET_ID}：正常版本结束\n`;
const FAIL_MARKER = 'qinghe-devdata-failure-marker';
const FAIL_DF = `${NORMAL_DF}\nRUN echo "${FAIL_MARKER}" && exit 1\n`;
const ACCEPTED_DFS = new Set([NORMAL_DF, FAIL_DF]);

type VersionStatus = 'queued' | 'building' | 'ready' | 'failed';
type RuntimeEnv = {
  id: string;
  name: string;
  dockerfile: string;
  isDefault: boolean;
  onlineVersionId: string | null;
};
type RuntimeVer = {
  id: string;
  baseImageId: string;
  status: VersionStatus;
  imageId: string | null;
  error: string | null;
  buildLog: string;
};
type VerRec = { id: string; scenario: string; status: VersionStatus; recordedAt: string };
type RuntimeManifest = {
  dataset: string;
  section: 'runtime';
  source: { origin: string; via: 'e2e-ui'; updatedAt: string };
  environmentName: string;
  runtimeEnvironmentId: string;
  publishedVersionId: string | null;
  failedAttempts?: (VerRec & { error: string | null; baseImageId: string })[];
  versions: { success: VerRec | null; failure: VerRec | null };
  relations: {
    environmentId: string;
    successVersionId: string | null;
    failureVersionId: string | null;
    publishedVersionId: string | null;
  };
  status: 'in_progress' | 'ready' | 'partial' | 'conflict';
  gaps: string[];
};

function conflict(msg: string): never {
  throw new Error(`[${DATASET_ID}] 运行环境冲突：${msg}。`);
}
function gap(msg: string): never {
  throw new Error(`[${DATASET_ID}] 运行环境缺口：${msg}。`);
}
const shortId = (id: string) => {
  const b = id.includes('_') ? id.slice(id.indexOf('_') + 1) : id;
  return b.length > 8 ? b.slice(-8) : b;
};
const fetchEnv = (b: Browser, id: string) => api<RuntimeEnv>(b, `/api/runtime-environments/${enc(id)}`);
const fetchVer = (b: Browser, envId: string, verId: string) =>
  api<RuntimeVer>(b, `/api/runtime-environments/${enc(envId)}/versions/${enc(verId)}`);

async function pollVer(b: Browser, envId: string, verId: string, label: string) {
  return poll(
    async () => {
      try {
        return await fetchVer(b, envId, verId);
      } catch (e) {
        if (e instanceof DatasetApiError && e.status === 404) conflict(`manifest 记录的版本 ${verId} 已不存在`);
        throw e;
      }
    },
    (v) => v.status === 'ready' || v.status === 'failed',
    `${label}版本 ${verId}`,
    31 * 60_000,
    3_000,
  );
}

async function openEnv(app: App, screen: Screen, envId: string) {
  await app.open(`/runtime-environments/${enc(envId)}`);
  await expect(screen.getByRole('heading', { level: 1, name: ENV_NAME })).toBeVisible();
}

async function ensureDockerfile(b: Browser, screen: Screen, app: App, envId: string, df: string) {
  if ((await fetchEnv(b, envId)).dockerfile === df) return;
  await openEnv(app, screen, envId);
  await b.locator('#runtime-environment-dockerfile').fill(df);
  await screen.getByRole('button', { name: '保存更改' }).tap();
  await expect(screen.getByText('已保存', { exact: true })).toBeVisible();
  await poll(
    () => fetchEnv(b, envId),
    (e) => e.dockerfile === df,
    'Dockerfile 保存未生效',
    60_000,
    1_000,
  );
}

async function startBuild(b: Browser, screen: Screen, envId: string) {
  const waitRes = b.waitForResponse(new RegExp(`/api/runtime-environments/${envId}/versions$`));
  await screen.getByRole('button', '构建新版本').first().tap();
  const res = await waitRes;
  if (res.status !== 202) gap(`提交构建失败（HTTP ${res.status}）：${(await res.text()).slice(-500)}`);
  return res.json<RuntimeVer>();
}

function assertSuccess(v: RuntimeVer) {
  if (v.status !== 'ready') gap(`正常版本 ${v.id} 未就绪（${v.status}）`);
  if (!v.imageId) gap(`正常版本 ${v.id} 没有真实镜像 ID`);
  if (!v.buildLog.includes('verify: ok')) gap(`正常版本 ${v.id} 构建日志缺少「verify: ok」`);
}

function assertFailure(v: RuntimeVer) {
  if (v.status !== 'failed') conflict(`失败验收版本 ${v.id} 状态为 ${v.status}`);
  if (!v.error?.trim()) gap(`失败版本 ${v.id} 没有失败原因`);
  if (!v.buildLog.includes(FAIL_MARKER) || !/exit code:\s*1|exit 1/.test(v.buildLog)) {
    gap(`失败版本 ${v.id} 缺少 RUN 非零退出证据`);
  }
}

function recordVer(m: RuntimeManifest, key: 'success' | 'failure', v: RuntimeVer, scenario: string) {
  m.versions[key] = { id: v.id, scenario, status: v.status, recordedAt: new Date().toISOString() };
  m.relations = {
    environmentId: m.runtimeEnvironmentId,
    successVersionId: m.versions.success?.id ?? null,
    failureVersionId: m.versions.failure?.id ?? null,
    publishedVersionId: m.publishedVersionId,
  };
}

async function verifyDataset(b: Browser) {
  if (!(await manifestExists('runtime'))) gap('缺少 runtime manifest，请先执行 bun run dev:data');
  const m = await readManifest<RuntimeManifest | null>('runtime', null);
  if (!m) gap('缺少 runtime manifest');
  if (m.dataset !== DATASET_ID) conflict(`manifest dataset 为 ${m.dataset}`);
  if (!m.runtimeEnvironmentId) conflict('manifest 缺少 runtimeEnvironmentId');
  if (m.status !== 'ready') gap(`manifest 状态为 ${m.status}，不是 ready`);
  const env = await fetchEnv(b, m.runtimeEnvironmentId);
  if (env.name !== ENV_NAME) conflict(`环境名称为「${env.name}」`);
  if (env.isDefault) conflict('数据集环境被设成了平台默认环境');
  if (env.dockerfile !== NORMAL_DF) conflict('数据集环境当前 Dockerfile 不是正常草稿');
  if (!m.publishedVersionId || env.onlineVersionId !== m.publishedVersionId) conflict('线上指针与 manifest 不一致');
  const sId = m.versions.success?.id;
  const fId = m.versions.failure?.id;
  if (!sId || !fId) gap('manifest 缺少成功或失败版本 ID');
  assertSuccess(await fetchVer(b, env.id, sId));
  assertFailure(await fetchVer(b, env.id, fId));
}

test(
  'dev data: 青禾采购运行环境（正常版本发布 + RUN 非零失败版本）',
  {
    session: 'admin',
    timeout: 75 * 60_000,
  },
  async ({ app, screen, browser }) => {
    test.skip(process.env.E2E_DEV_DATA !== '1', '专用数据构建用例：仅 E2E_DEV_DATA=1 时运行');
    await app.open('/runtime-environments');
    if (process.env.E2E_DEV_DATA_VERIFY === '1') {
      await verifyDataset(browser);
      return;
    }
    const origin = new URL(await browser.url()).origin;
    const list = await apiAllPages<RuntimeEnv>(browser, '/api/runtime-environments');
    let m = await readManifest<RuntimeManifest | null>('runtime', null);
    const named = list.filter((e) => e.name === ENV_NAME);
    let env: RuntimeEnv;

    if (m) {
      if (m.dataset !== DATASET_ID || m.environmentName !== ENV_NAME || !m.runtimeEnvironmentId) {
        conflict('manifest 身份或名称不一致');
      }
      const byId = list.find((e) => e.id === m?.runtimeEnvironmentId);
      if (!byId) conflict(`manifest 记录的环境 ${m.runtimeEnvironmentId} 已不存在`);
      if (byId.name !== ENV_NAME || (named.length && named[0]?.id !== byId.id)) conflict('环境名称冲突');
      if (byId.isDefault || !ACCEPTED_DFS.has(byId.dockerfile)) conflict('数据集环境配置已被修改');
      if (m.publishedVersionId && byId.onlineVersionId !== m.publishedVersionId) conflict('线上指针已被改动');
      env = byId;
    } else if (named.length) {
      conflict(`已存在未归属的同名环境 ${named.map((e) => e.id).join('、')}`);
    } else {
      await screen.getByRole('button', '新建环境').first().tap();
      await browser.locator('#runtime-environment-name').fill(ENV_NAME);
      await browser.locator('#runtime-environment-dockerfile').fill(NORMAL_DF);
      await screen.getByRole('button', { name: '创建', exact: true }).tap();
      await expect(browser).toHaveURL(/\/runtime-environments\/rte_[^/?#]+/);
      const id = (await browser.url()).match(/\/runtime-environments\/([^/?#]+)/)?.[1];
      if (!id) gap('创建环境后 URL 中没有环境 ID');
      env = await fetchEnv(browser, id);
      m = {
        dataset: DATASET_ID,
        section: 'runtime',
        source: { origin, via: 'e2e-ui', updatedAt: new Date().toISOString() },
        environmentName: ENV_NAME,
        runtimeEnvironmentId: env.id,
        publishedVersionId: null,
        versions: { success: null, failure: null },
        relations: {
          environmentId: env.id,
          successVersionId: null,
          failureVersionId: null,
          publishedVersionId: null,
        },
        status: 'in_progress',
        gaps: [],
      };
    }
    m.source = { origin, via: 'e2e-ui', updatedAt: new Date().toISOString() };
    writeManifest('runtime', m);

    let okVer = m.versions.success ? await pollVer(browser, env.id, m.versions.success.id, '成功') : null;
    if (okVer?.status === 'failed' && process.env.E2E_DEV_DATA_RETRY_RUNTIME_VERSION === okVer.id) {
      m.failedAttempts ??= [];
      if (!m.failedAttempts.some((a) => a.id === okVer?.id)) {
        m.failedAttempts.push({
          id: okVer.id,
          scenario: 'normal-dockerfile',
          status: 'failed',
          error: okVer.error,
          baseImageId: okVer.baseImageId,
          recordedAt: new Date().toISOString(),
        });
      }
      writeManifest('runtime', m);
      okVer = null;
    }
    if (!okVer) {
      await openEnv(app, screen, env.id);
      await ensureDockerfile(browser, screen, app, env.id, NORMAL_DF);
      const q = await startBuild(browser, screen, env.id);
      recordVer(m, 'success', q, 'normal-dockerfile');
      writeManifest('runtime', m);
      okVer = await pollVer(browser, env.id, q.id, '成功');
    }
    assertSuccess(okVer);

    const curEnv = await fetchEnv(browser, env.id);
    if (curEnv.onlineVersionId !== okVer.id) {
      if (curEnv.onlineVersionId !== null) conflict(`线上指针已被改为 ${curEnv.onlineVersionId}`);
      await openEnv(app, screen, env.id);
      const row = browser
        .locator('[data-slot="table-row"]')
        .filter({ hasText: shortId(okVer.id) })
        .first();
      const waitPub = browser.waitForResponse(new RegExp(`/api/runtime-environments/${env.id}/online-version$`));
      await row.getByRole('button', { name: '设为线上' }).tap();
      if ((await waitPub).status !== 200) gap(`发布版本 ${okVer.id} 失败`);
      await poll(
        () => fetchEnv(browser, env.id),
        (e) => e.onlineVersionId === okVer.id,
        '线上指针更新',
        60_000,
        1_000,
      );
    }
    m.publishedVersionId = okVer.id;
    recordVer(m, 'success', okVer, 'normal-dockerfile');
    writeManifest('runtime', m);

    const origDf = (await fetchEnv(browser, env.id)).dockerfile;
    const errs: unknown[] = [];
    try {
      let failVer: RuntimeVer;
      if (m.versions.failure) {
        failVer = await pollVer(browser, env.id, m.versions.failure.id, '失败验收');
      } else {
        await ensureDockerfile(browser, screen, app, env.id, FAIL_DF);
        const q = await startBuild(browser, screen, env.id);
        recordVer(m, 'failure', q, 'run-exit-1');
        writeManifest('runtime', m);
        failVer = await pollVer(browser, env.id, q.id, '失败验收');
      }
      assertFailure(failVer);
      recordVer(m, 'failure', failVer, 'run-exit-1');
      writeManifest('runtime', m);
    } catch (e) {
      errs.push(e);
    } finally {
      try {
        await ensureDockerfile(browser, screen, app, env.id, origDf);
      } catch (e) {
        errs.push(e);
      }
    }
    if (errs.length === 1) throw errs[0];
    if (errs.length > 1) throw new AggregateError(errs, '运行环境失败验收与 Dockerfile 恢复均失败');

    const finalEnv = await poll(
      () => fetchEnv(browser, env.id),
      (e) => e.onlineVersionId === okVer.id && e.dockerfile === origDf,
      '线上指针或草稿恢复',
      60_000,
      1_000,
    );
    if (finalEnv.isDefault || finalEnv.onlineVersionId !== m.publishedVersionId) conflict('最终环境状态异常');
    m.status = m.gaps.length === 0 ? 'ready' : 'partial';
    m.source = { origin, via: 'e2e-ui', updatedAt: new Date().toISOString() };
    writeManifest('runtime', m);
  },
);

test('dev data verify: 青禾运行环境只读验收', { session: 'admin', tags: ['verify'] }, async ({ app, browser }) => {
  test.skip(process.env.E2E_DEV_DATA !== '1', '专用数据验收用例：仅 bun run dev:data:verify 时运行');
  await app.open('/runtime-environments');
  await verifyDataset(browser);
});
