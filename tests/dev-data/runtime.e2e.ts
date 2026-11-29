import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import {
  apiClient,
  type Client,
  type Ctx,
  DATASET_ID,
  DatasetApiError,
  enc,
  failer,
  manifestExists,
  must,
  nowIso,
  pollUntil,
  readManifest,
  requireOrigin,
  tapBtn,
  uiCreate,
  writeManifest,
} from './lib.js';

const ENV_NAME = '【青禾演示】采购运行环境';
const NORMAL_DF = `# syntax=docker/dockerfile:1\nARG RUNTIME_BASE_IMAGE=agentport/sandbox:dev\nFROM \${RUNTIME_BASE_IMAGE}\n\nUSER root\n# ${DATASET_ID}：正常运行版本，复用平台 SANDBOX_IMAGE 基座，不安装额外系统包。\n\nUSER node\nWORKDIR /app\n# ${DATASET_ID}：正常版本结束\n`;
const FAILURE_DF = `${NORMAL_DF}\nRUN echo "qinghe-devdata-failure-marker" && exit 1\n`;

type VersionStatus = 'queued' | 'building' | 'ready' | 'failed';
type Env = {
  id: string;
  name: string;
  dockerfile: string;
  isDefault: boolean;
  onlineVersionId: string | null;
};
type EnvVer = {
  id: string;
  environmentId: string;
  baseImageId: string;
  status: VersionStatus;
  error: string | null;
  imageId: string | null;
  buildLog: string;
};
type VerRec = { id: string; scenario: string; status: VersionStatus; recordedAt: string };

const newRuntimeManifest = (origin: string, envId: string) => ({
  dataset: DATASET_ID,
  section: 'runtime' as const,
  source: { origin, via: 'e2e-ui' as const, updatedAt: nowIso() },
  environmentName: ENV_NAME,
  runtimeEnvironmentId: envId,
  publishedVersionId: null as string | null,
  failedAttempts: undefined as
    | Array<VerRec & { error: string | null; baseImageId: string }>
    | undefined,
  versions: { success: null as VerRec | null, failure: null as VerRec | null },
  status: 'in_progress' as 'in_progress' | 'ready' | 'partial' | 'conflict',
  gaps: [] as string[],
});
type RuntimeManifest = ReturnType<typeof newRuntimeManifest>;

const conflict = failer(`[${DATASET_ID}] 运行环境冲突：`);
const gap = failer(`[${DATASET_ID}] 运行环境缺口：`);
const shortId = (id: string) => (id.includes('_') ? id.slice(id.indexOf('_') + 1) : id).slice(-8);
const rvPath = (envId: string, verId: string) =>
  `/api/runtime-environments/${enc(envId)}/versions/${enc(verId)}`;
const fetchEnv = (c: Client, id: string) => c.get<Env>(`/api/runtime-environments/${enc(id)}`);
const saveRuntime = (m: RuntimeManifest, origin?: string) => {
  if (origin) m.source = { origin, via: 'e2e-ui', updatedAt: nowIso() };
  writeManifest('runtime', m);
};
const setVer = (m: RuntimeManifest, key: 'success' | 'failure', v: EnvVer, scenario: string) => {
  m.versions[key] = { id: v.id, scenario, status: v.status, recordedAt: nowIso() };
  saveRuntime(m);
};

async function pollVersion(client: Client, envId: string, verId: string, label: string) {
  return pollUntil(
    `${label}版本 ${verId} 终态`,
    async () => {
      try {
        return await client.get<EnvVer>(rvPath(envId, verId));
      } catch (e) {
        if (e instanceof DatasetApiError && e.status === 404)
          return conflict(`manifest 记录的版本 ${verId} 已不存在`);
        throw e;
      }
    },
    (v) => v.status === 'ready' || v.status === 'failed',
    { timeoutMs: 31 * 60_000, intervalMs: 3_000 },
  );
}

async function ensureDockerfile(ctx: Ctx, envId: string, dockerfile: string) {
  if ((await fetchEnv(ctx.client, envId)).dockerfile === dockerfile) return;
  await ctx.app.open(`/runtime-environments/${enc(envId)}`);
  await expect(ctx.screen.getByRole('heading', { level: 1, name: ENV_NAME })).toBeVisible();
  await ctx.browser.locator('#runtime-environment-dockerfile').fill(dockerfile);
  await tapBtn(ctx.screen, '保存更改');
  await expect(ctx.screen.getByText('已保存', { exact: true })).toBeVisible();
  await pollUntil(
    'Dockerfile 保存生效',
    () => fetchEnv(ctx.client, envId),
    (e) => e.dockerfile === dockerfile,
  );
}

async function buildAndWait(
  ctx: Ctx,
  m: RuntimeManifest,
  envId: string,
  key: 'success' | 'failure',
  dockerfile: string,
  scenario: string,
  label: string,
) {
  await ensureDockerfile(ctx, envId, dockerfile);
  const resP = ctx.browser.waitForResponse(
    new RegExp(`/api/runtime-environments/${envId}/versions$`),
  );
  await ctx.screen.getByRole('button', '构建新版本').first().tap();
  const res = await resP;
  if (res.status !== 202)
    gap(`提交构建失败（HTTP ${res.status}）：${(await res.text()).slice(-500)}`);
  const queued = await res.json<EnvVer>();
  setVer(m, key, queued, scenario);
  return pollVersion(ctx.client, envId, queued.id, label);
}

function assertSuccessEvidence(v: EnvVer) {
  if (v.status !== 'ready' || v.imageId === null || !v.buildLog.includes('verify: ok'))
    gap(`正常版本 ${v.id} 状态(${v.status})/镜像/verify: ok 证据不足`);
}

function assertFailureEvidence(v: EnvVer) {
  if (v.status !== 'failed') conflict(`失败验收版本 ${v.id} 实际状态为 ${v.status}`);
  if (
    !v.error?.trim() ||
    !v.buildLog.includes('qinghe-devdata-failure-marker') ||
    !/exit code:\s*1|exit 1/.test(v.buildLog)
  )
    gap(`失败版本 ${v.id} 缺少失败原因或 RUN 非零退出证据`);
}

async function verifyDataset(client: Client) {
  const m = (await manifestExists('runtime'))
    ? await readManifest<RuntimeManifest | null>('runtime', null)
    : null;
  if (!m) return gap('缺少 runtime manifest，请先执行 bun run dev:data');
  if (m.dataset !== DATASET_ID || !m.runtimeEnvironmentId)
    return conflict(`manifest dataset 异常：${m.dataset}`);
  if (m.status !== 'ready') gap(`manifest 状态为 ${m.status}，不是 ready`);
  const env = await fetchEnv(client, m.runtimeEnvironmentId);
  if (env.name !== ENV_NAME || env.isDefault || env.dockerfile !== NORMAL_DF)
    conflict(`环境 ${env.id} 状态或草稿异常`);
  if (m.publishedVersionId === null || env.onlineVersionId !== m.publishedVersionId)
    conflict('线上指针与 manifest 不一致');
  assertSuccessEvidence(
    await client.get<EnvVer>(
      rvPath(env.id, must(m.versions.success?.id, 'manifest 缺少成功版本 ID')),
    ),
  );
  assertFailureEvidence(
    await client.get<EnvVer>(
      rvPath(env.id, must(m.versions.failure?.id, 'manifest 缺少失败版本 ID')),
    ),
  );
}

test('dev data: 青禾采购运行环境（正常版本发布 + RUN 非零失败版本）', {
  session: 'admin',
  timeout: 75 * 60_000,
}, async ({ app, screen, browser }) => {
  test.skip(
    process.env.E2E_DEV_DATA !== '1',
    '专用数据构建用例：仅 E2E_DEV_DATA=1 时运行，普通回归不执行',
  );
  await app.open('/runtime-environments');
  const client = apiClient(browser);
  if (process.env.E2E_DEV_DATA_VERIFY === '1') return verifyDataset(client);

  const ctx: Ctx = { app, screen, browser, client };
  const origin = await requireOrigin(app, browser);
  const list = await client.pages<Env>('/api/runtime-environments');
  const loaded = await readManifest<RuntimeManifest | null>('runtime', null);
  const named = list.filter((e) => e.name === ENV_NAME);
  let env: Env;
  let manifest: RuntimeManifest;

  if (loaded) {
    if (
      loaded.dataset !== DATASET_ID ||
      loaded.environmentName !== ENV_NAME ||
      !loaded.runtimeEnvironmentId
    )
      conflict(`manifest 身份异常（${loaded.dataset}）`);
    const byId = list.find((c) => c.id === loaded.runtimeEnvironmentId);
    if (!byId)
      return conflict(
        named.length > 0 ? 'manifest 记录的环境不存在，但同名存在' : 'manifest 记录的环境已不存在',
      );
    if (byId.name !== ENV_NAME || (named[0] && named[0].id !== byId.id) || byId.isDefault)
      conflict(`环境 ${byId.id} 归属或默认状态异常`);
    if (byId.dockerfile !== NORMAL_DF && byId.dockerfile !== FAILURE_DF)
      conflict('数据集环境 Dockerfile 已被修改');
    if (loaded.publishedVersionId !== null && byId.onlineVersionId !== loaded.publishedVersionId)
      conflict(
        `线上指针已被改动（当前 ${byId.onlineVersionId}，manifest ${loaded.publishedVersionId}）`,
      );
    env = byId;
    manifest = loaded;
  } else if (named.length > 0) {
    return conflict(
      `已存在同名环境 ${named.map((c) => c.id).join('、')}，但 manifest 未记录其归属`,
    );
  } else {
    await uiCreate(
      ctx,
      '/runtime-environments',
      '新建环境',
      { '#runtime-environment-name': ENV_NAME, '#runtime-environment-dockerfile': NORMAL_DF },
      '创建',
    );
    await expect(browser).toHaveURL(/\/runtime-environments\/rte_[^/?#]+/);
    env = await fetchEnv(
      client,
      must(
        (await browser.url()).match(/\/runtime-environments\/([^/?#]+)/)?.[1],
        '创建环境后缺少 ID',
      ),
    );
    manifest = newRuntimeManifest(origin, env.id);
  }
  manifest.runtimeEnvironmentId = env.id;
  saveRuntime(manifest, origin);

  let successVer = manifest.versions.success
    ? await pollVersion(client, env.id, manifest.versions.success.id, '成功')
    : null;
  if (
    successVer?.status === 'failed' &&
    process.env.E2E_DEV_DATA_RETRY_RUNTIME_VERSION === successVer.id
  ) {
    manifest.failedAttempts ??= [];
    if (!manifest.failedAttempts.some((a) => a.id === successVer?.id)) {
      manifest.failedAttempts.push({
        id: successVer.id,
        scenario: 'normal-dockerfile',
        status: 'failed',
        error: successVer.error,
        baseImageId: successVer.baseImageId,
        recordedAt: nowIso(),
      });
    }
    saveRuntime(manifest);
    successVer = null;
  }
  if (!successVer) {
    await app.open(`/runtime-environments/${enc(env.id)}`);
    await expect(screen.getByRole('heading', { level: 1, name: ENV_NAME })).toBeVisible();
    successVer = await buildAndWait(
      ctx,
      manifest,
      env.id,
      'success',
      NORMAL_DF,
      'normal-dockerfile',
      '成功',
    );
  }
  assertSuccessEvidence(successVer);

  const beforePublish = await fetchEnv(client, env.id);
  if (beforePublish.onlineVersionId !== successVer.id) {
    if (beforePublish.onlineVersionId !== null)
      conflict(`线上指针已被外部改为 ${beforePublish.onlineVersionId}`);
    await app.open(`/runtime-environments/${enc(env.id)}`);
    const row = browser
      .locator('[data-slot="table-row"]')
      .filter({ hasText: shortId(successVer.id) })
      .first();
    await expect(row.getByRole('button', { name: '设为线上' })).toBeVisible();
    const resP = browser.waitForResponse(
      new RegExp(`/api/runtime-environments/${env.id}/online-version$`),
    );
    await row.getByRole('button', { name: '设为线上' }).tap();
    const res = await resP;
    if (res.status !== 200) gap(`发布版本 ${successVer.id} 失败（HTTP ${res.status}）`);
    await pollUntil(
      `线上指针指向 ${successVer.id}`,
      () => fetchEnv(client, env.id),
      (e) => e.onlineVersionId === successVer.id,
    );
  }
  manifest.publishedVersionId = successVer.id;
  setVer(manifest, 'success', successVer, 'normal-dockerfile');

  const originalDf = (await fetchEnv(client, env.id)).dockerfile;
  const errors: unknown[] = [];
  try {
    const failureVer = manifest.versions.failure
      ? await pollVersion(client, env.id, manifest.versions.failure.id, '失败验收')
      : await buildAndWait(ctx, manifest, env.id, 'failure', FAILURE_DF, 'run-exit-1', '失败验收');
    assertFailureEvidence(failureVer);
    setVer(manifest, 'failure', failureVer, 'run-exit-1');
  } catch (e) {
    errors.push(e);
  } finally {
    try {
      await ensureDockerfile(ctx, env.id, originalDf);
    } catch (e) {
      errors.push(e);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1)
    throw new AggregateError(errors, '运行环境失败验收与 Dockerfile 恢复均失败');

  await pollUntil(
    '线上指针与原草稿恢复',
    () => fetchEnv(client, env.id),
    (c) => c.onlineVersionId === successVer.id && c.dockerfile === originalDf,
  );
  manifest.status = manifest.gaps.length === 0 ? 'ready' : 'partial';
  saveRuntime(manifest, origin);
  await verifyDataset(client);
});

test('dev data verify: 青禾运行环境只读验收', { session: 'admin', tags: ['verify'] }, async ({
  app,
  browser,
}) => {
  test.skip(
    process.env.E2E_DEV_DATA !== '1',
    '专用数据验收用例：仅 bun run dev:data:verify 时运行',
  );
  await app.open('/runtime-environments');
  await verifyDataset(apiClient(browser));
});
