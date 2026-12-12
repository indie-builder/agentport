import { sha256Hex } from '@agentport/core';

import * as K from './connector-kit.js';

const absPath = (rel: string) => (rel ? `/${rel}` : '/');
const extId = (kind: string, repoId: string, rel: string) => `seafile:${kind}:${repoId}:${sha256Hex(absPath(rel))}`;

async function authenticate(config: K.SourceConfig, signal?: AbortSignal) {
  const repoId = K.reqVal(config.settings.repoId, 'seafile repo ID is invalid');
  if (!/^[0-9A-Za-z-]+$/.test(repoId)) throw new Error(`seafile repo ID is invalid: ${repoId}`);
  const rawPaths = config.settings.paths;
  if (rawPaths !== undefined && !Array.isArray(rawPaths)) throw new Error('seafile paths must be an array');
  const paths = K.strArr(rawPaths).map((v) => {
    const t = v.replace(/^\/+|\/+$/g, '');
    if (!t) return '';
    const segs = t.split('/');
    K.assertCanonicalSegments(segs, `seafile path is not a canonical repo-relative path: ${v}`);
    return segs.join('/');
  });
  const network = K.netOpts(config);
  const { base: root } = await K.validateSiteUrl(config.url, network, 'seafile base URL');
  const token = K.reqVal(config.credentials.apiToken, 'seafile credentials.apiToken is required');
  const api = root.endsWith('/api2') ? root : `${root}/api2`;
  return { repoId, paths, network, http: K.createClient(api, K.bearer(token), network, signal) };
}
type Auth = Awaited<ReturnType<typeof authenticate>>;

const listDir = (a: Auth, rel: string, itemFailure = false) =>
  a.http.arr(`/repos/${K.enc(a.repoId)}/dir/?p=${K.enc(absPath(rel))}`, 'seafile directory', {
    authFailure: itemFailure ? 'item' : 'source',
  });

export async function readSeafile({ config, signal, col }: K.ReadCtx): Promise<void> {
  const auth = await authenticate(config, signal);
  signal?.throwIfAborted();
  const [seenFile, seenDir] = [K.once(), K.once()];

  const walk = async (rel: string, isRoot: boolean): Promise<void> => {
    if (!seenDir(rel)) return;
    signal?.throwIfAborted();
    let entries: unknown[];
    try {
      entries = await listDir(auth, rel, !isRoot);
    } catch (err) {
      K.rethrowAuth(err);
      if (isRoot) throw err;
      return col.fail(extId('dir', auth.repoId, rel), rel || '/', err);
    }
    const [seenName, dirId] = [K.once(), extId('dir', auth.repoId, rel)];
    const subdirs: string[] = [];
    const files: Array<{
      fid: string;
      name: string;
      child: string;
      mime: string;
      size: number | undefined;
      mtime: number | undefined;
      listedOid: string | undefined;
    }> = [];
    for (const raw of entries) {
      signal?.throwIfAborted();
      const o = K.asObj(raw, 'seafile directory');
      const [type, name] = [K.reqStr(o.type, 'seafile directory'), K.reqStr(o.name, 'seafile directory')];
      const [size, mtime, listedOid] = [K.optNum(o.size), K.optNum(o.mtime), K.optStr(o.id) ?? K.optStr(o.oid)];
      if (!K.isSafeSegment(name, true)) {
        col.failRaw(dirId, rel || '/', 'invalid_response', `unsafe entry name ${JSON.stringify(name)}`);
        continue;
      }
      if (!seenName(name)) {
        col.failRaw(dirId, name, 'invalid_response', `duplicate directory entry ${name}`);
        continue;
      }
      const child = rel ? `${rel}/${name}` : name;
      if (type === 'dir') {
        subdirs.push(child);
        continue;
      }
      if (type !== 'file') {
        col.failRaw(extId('entry', auth.repoId, child), name, 'invalid_response', `unknown seafile entry type ${type}`);
        continue;
      }
      const [fid, mime] = [extId('file', auth.repoId, child), K.mimeOf(name)];
      if (!seenFile(fid)) continue;
      if (!mime) {
        col.unsupported(fid, name);
        continue;
      }
      files.push({ fid, name, child, mime, size, mtime, listedOid });
    }
    await K.mapConcurrent(
      files,
      async ({ fid, name, child, mime, size, mtime, listedOid }) => {
        await col.guard(fid, name, signal, async () => {
          const linkRes = await auth.http.raw(`/repos/${K.enc(auth.repoId)}/file/?p=${K.enc(absPath(child))}&reuse=1`);
          const [linkOid, linkUrl] = [
            linkRes.headers.get('oid'),
            K.reqStr(await K.jsonRes(linkRes, 'seafile download link'), 'seafile download link'),
          ];
          if (listedOid !== undefined && linkOid === null)
            throw K.itemErr('seafile download link did not return an object ID', 'invalid_response');
          if (listedOid !== undefined && linkOid !== null && linkOid !== listedOid)
            throw K.itemErr('seafile download link object ID differs from the listing', 'fetch_failed', true);
          const dl = await K.fetchChecked(linkUrl, { authFailure: 'item', ...auth.network, ...K.signalOpt(signal) });
          const [dlOid, bytes] = [dl.headers.get('x-seafile-object-id'), await K.readBytesCapped(dl, 'seafile file')];
          if (listedOid !== undefined && dlOid !== null && dlOid !== listedOid)
            throw K.itemErr('seafile downloaded object ID differs from the listing', 'fetch_failed', true);
          K.checkBytes(bytes, 'seafile file', size);
          const parts = [listedOid ?? '', mtime, size].map((v) => (v === undefined ? '' : String(v)));
          col.bin(fid, name, child, bytes, mime, { rev: parts.some(Boolean) ? parts.join(':') : undefined });
        });
      },
      signal,
      8,
    );
    for (const sub of subdirs) await walk(sub, false);
  };
  for (const root of auth.paths.length ? [...new Set(auth.paths)] : ['']) await walk(root, true);
}

export async function probeSeafile(config: K.SourceConfig, signal?: AbortSignal): Promise<void> {
  const auth = await authenticate(config, signal);
  signal?.throwIfAborted();
  await K.readBytesCapped(await auth.http.raw('/auth/ping/'), 'seafile ping');
  for (const root of auth.paths.length ? [...new Set(auth.paths)] : ['']) {
    await listDir(auth, root);
    signal?.throwIfAborted();
  }
}
