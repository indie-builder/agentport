import { pluginsContract } from '@agentport/contract/plugins';
import { fail, NOT_FOUND_MESSAGES } from '@agentport/core';
import { repo as dbRepo } from '@agentport/db';
import * as S from '@agentport/shared';
import { requireResource, requireUser, resourceAccessFilter } from '../../http/access.js';
import { domainAudit } from '../../http/audit.js';
import type { RequestContext as Ctx } from '../../http/context.js';
import { isPgCode } from '../../http/errors.js';
import { routerFor } from '../../http/orpc.js';
import { mapPage } from '../../http/pagination.js';
import { runQueueJobAndWait } from '../../queue/job-wait.js';
import { type PluginRow, parsePluginFiles, toPluginApi, toPluginWrite } from './parse.js';

const os = routerFor(pluginsContract);
const srv = dbRepo.servers;
const audit = domainAudit('plugin');
const NF = NOT_FOUND_MESSAGES.plugin;
const INFRA_RE = /无法启动|沙盒|安装缓存|docker|Docker|镜像|worker/i;
type Lv = S.ResourceAccessLevel;
const filesOf = async (db: Ctx['db'], id: string): Promise<S.PluginFileInput[]> =>
  (await srv.listPluginFiles(db, id)).map(({ path, content, executable }) => ({
    path,
    content,
    executable,
  }));
const authP = (c: Ctx, r: PluginRow | null | undefined, perm: S.PermissionId, lv: Lv) =>
  requireResource(c, r, perm, 'plugin', lv, NF);
const reqP = async (c: Ctx, id: string, perm: S.PermissionId, lv: Lv) =>
  authP(c, await srv.getPlugin(c.db, id), perm, lv);
const reused = async (db: Ctx['db'], r: PluginRow) => ({
  plugin: toPluginApi(r, await filesOf(db, r.id)),
  warnings: [] as string[],
  reused: true,
});
type AdoptBody = { plugin: S.Plugin; warnings: string[]; reused: boolean };
const wrap = (body: AdoptBody) => ({ status: body.reused ? (200 as const) : (201 as const), body });

function sameFiles(cur: S.PluginFileInput[], next: S.PluginFileInput[]) {
  if (cur.length !== next.length) return false;
  const by = new Map(cur.map((f) => [f.path, f]));
  return next.every((f) => {
    const s = by.get(f.path);
    return (
      s !== undefined &&
      s.content === f.content &&
      (s.executable ?? false) === (f.executable ?? false)
    );
  });
}
async function runNative(c: Ctx, payload: S.NativePluginAction) {
  const timeoutMs = S.NATIVE_PLUGIN_WAIT_TIMEOUT_MS;
  const logger = { warn: (o: object) => c.log.warn(o, 'native plugin queue error') };
  const q1 = {
    redisUrl: c.config.REDIS_URL,
    queueName: S.NATIVE_PLUGINS_QUEUE,
    jobName: payload.action,
  };
  const res = await runQueueJobAndWait({ ...q1, payload, timeoutMs, logger });
  if (res.status === 'timeout') {
    c.log.warn({ action: payload.action, timeoutMs }, 'native plugin action timed out');
    const sec = Math.round(timeoutMs / 1000);
    fail('SERVICE_UNAVAILABLE', `插件安装等待超时（${sec} 秒），请确认 worker 与 Docker 正常`);
  }
  if (res.status === 'failed' || res.status === 'error') {
    const err = res.status === 'failed' ? new Error(res.message) : res.error;
    c.log.warn({ err, action: payload.action }, 'native plugin queue failed');
    fail('SERVICE_UNAVAILABLE', '插件安装队列不可用，请确认 worker 正在运行后重试');
  }
  const parsed = S.nativePluginOutputSchema.safeParse(res.value);
  if (!parsed.success) {
    const logD = { action: payload.action, issues: parsed.error.issues };
    c.log.warn(logD, 'native plugin worker returned invalid output');
    fail('UPSTREAM_FAILED', '插件安装器返回了无法识别的结果，请稍后重试');
  }
  if (!parsed.data.ok) {
    const code = INFRA_RE.test(parsed.data.error) ? 'SERVICE_UNAVAILABLE' : 'INVALID_INPUT';
    fail(code, parsed.data.error);
  }
  return parsed.data;
}
async function adopt(
  c: Ctx,
  act: S.NativePluginAction,
  slugIn: string | undefined,
  aud: 'installed' | 'adopted',
  miss: string,
) {
  const out = await runNative(c, act);
  if (!('files' in out)) fail('UPSTREAM_FAILED', miss);
  const { pluginId } = out.plugin;
  const slug = slugIn ?? pluginId.split('@')[0] ?? pluginId;
  const ex = await srv.getPluginBySourceId(c.db, pluginId);
  const parsed = parsePluginFiles({ files: out.files, slug });
  const { files, ...inp } = parsed.input;
  const fin = async (r: PluginRow, a: 'updated' | 'installed' | 'adopted', isReused: boolean) => {
    await audit(c, a, r.id, { slug: r.slug, sourceId: pluginId, files: files.length });
    return wrap({ plugin: toPluginApi(r, files), warnings: parsed.warnings, reused: isReused });
  };
  if (ex) {
    await authP(c, ex, 'plugins.read', 'read');
    const same =
      ex.version === parsed.input.version && sameFiles(await filesOf(c.db, ex.id), files);
    if (same) return wrap(await reused(c.db, ex));
    await authP(c, ex, 'plugins.update', 'manage');
    const upd = await srv.replacePluginWithFiles(c.db, ex.id, toPluginWrite(inp, pluginId), files);
    return fin(upd ?? fail('NOT_FOUND', '插件已被删除，请重试'), 'updated', true);
  }
  try {
    const uid = requireUser(c).businessId;
    const r = await srv.createPluginWithFiles(c.db, toPluginWrite(inp, pluginId, uid), files);
    return await fin(r, aud, false);
  } catch (err) {
    if (!isPgCode(err, '23505')) throw err;
    const raced = await srv.getPluginBySourceId(c.db, pluginId);
    if (raced) {
      await authP(c, raced, 'plugins.read', 'read');
      return wrap(await reused(c.db, raced));
    }
    fail('CONFLICT', '已有同名插件占用该 slug 或名称，请先删除或换一个 slug');
  }
}

export const pluginsRouter = os.router({
  list: os.list.handler(async ({ context: c, input: { query: q } }) => {
    const access = await resourceAccessFilter(c, 'plugins.read', 'plugin', 'read');
    const page = await srv.listPlugins(c.db, { access, limit: q.limit, cursor: q.cursor });
    return mapPage(page, (r) => ({ ...toPluginApi(r, []), agentCount: r.agentCount }));
  }),
  native: os.native.handler(async ({ context: c }) => {
    const out = await runNative(c, { action: 'list' });
    if (!('installed' in out)) fail('UPSTREAM_FAILED', '安装器没有返回已安装列表，请稍后重试');
    const imp = await srv.getImportedPluginSourceIds(
      c.db,
      out.installed.map((p) => p.pluginId),
    );
    return { installed: out.installed.map((p) => ({ ...p, imported: imp.has(p.pluginId) })) };
  }),
  install: os.install.handler(({ context: c, input: { body: b } }) => {
    const act = { action: 'install' as const, marketplace: b.marketplace, plugin: b.plugin };
    return adopt(c, act, b.slug, 'installed', '安装器没有返回插件文件，请稍后重试');
  }),
  importNative: os.importNative.handler(async ({ context: c, input: { body: b } }) => {
    const ex = await srv.getPluginBySourceId(c.db, b.pluginId);
    if (ex) {
      await authP(c, ex, 'plugins.read', 'read');
      return { status: 200, body: await reused(c.db, ex) };
    }
    const act = { action: 'read' as const, pluginId: b.pluginId };
    return adopt(c, act, b.slug, 'adopted', '读取器没有返回插件文件，请稍后重试');
  }),
  get: os.get.handler(async ({ context: c, input: i }) => {
    await reqP(c, i.params.id, 'plugins.read', 'read');
    const r = (await srv.getPluginWithAgentCount(c.db, i.params.id)) ?? fail('NOT_FOUND', NF);
    return { ...toPluginApi(r, await filesOf(c.db, r.id)), agentCount: r.agentCount };
  }),
  update: os.update.handler(async ({ context: c, input: { params: p, body: b } }) => {
    await reqP(c, p.id, 'plugins.update', 'manage');
    const { expectedUpdatedAt: exp, ...patch } = b;
    try {
      const { name, description, version } = patch;
      const n = name !== undefined ? { name } : {};
      const d = description !== undefined ? { description } : {};
      const v = version !== undefined ? { version } : {};
      const dt = exp === undefined ? undefined : new Date(exp);
      const r =
        (await srv.updatePluginMeta(c.db, p.id, { ...n, ...d, ...v }, dt)) ?? fail('NOT_FOUND', NF);
      await audit(c, 'updated', r.id, patch);
      return toPluginApi(r, await filesOf(c.db, r.id));
    } catch (err) {
      if (isPgCode(err, '23505')) fail('CONFLICT', '插件名或版本与已有插件冲突');
      throw err;
    }
  }),
  delete: os.delete.handler(async ({ context: c, input: i }) => {
    await reqP(c, i.params.id, 'plugins.delete', 'manage');
    if (!(await srv.deletePlugin(c.db, i.params.id))) fail('NOT_FOUND', NF);
    await audit(c, 'deleted', i.params.id, {});
  }),
});
