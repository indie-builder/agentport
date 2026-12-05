import { sha256Hex } from '@agentport/core';
import * as K from './connector-kit.js';
import { assertCanonicalSegments, isSafeSegment } from './source-paths.js';

const absPath = (rel: string) => (rel ? `/${rel}` : '/');
const extId = (kind: string, repoId: string, rel: string) =>
  `seafile:${kind}:${repoId}:${sha256Hex(absPath(rel))}`;

async function authenticate(config: K.SourceConfig, signal?: AbortSignal) {
  const repoId = K.reqVal(config.settings.repoId, 'seafile repo ID is invalid');
  if (!/^[0-9A-Za-z-]+$/.test(repoId)) throw new Error(`seafile repo ID is invalid: ${repoId}`);
  const rawPaths = config.settings.paths;
  if (rawPaths !== undefined && !Array.isArray(rawPaths))
    throw new Error('seafile paths must be an array');
  const paths = K.strArr(rawPaths).map((v) => {
    const t = v.replace(/^\/+|\/+$/g, '');
    if (!t) return '';
    const segs = t.split('/');
    assertCanonicalSegments(segs, `seafile path is not a canonical repo-relative path: ${v}`);
    return segs.join('/');
  });
  const network = K.netOpts(config);
  const { base: root } = await K.validateSiteUrl(config.url, network, 'seafile base URL');
  const token = K.reqVal(config.credentials.apiToken, 'seafile credentials.apiToken is required');
  const api = /\/api2$/.test(root) ? root : `${root}/api2`;
  return {
    repoId,
    paths,
    network,
    http: K.createClient(api, { authorization: `Bearer ${token}` }, network, signal),
  };
}
type Auth = Awaited<ReturnType<typeof authenticate>>;

const listDir = (a: Auth, rel: string, itemFailure = false) =>
  a.http.arr(`/repos/${K.enc(a.repoId)}/dir/?p=${K.enc(absPath(rel))}`, 'seafile directory', {
    authFailure: itemFailure ? 'item' : 'source',
  });

export async function readSeafile({
  config,
  cursor,
  signal,
  col,
}: K.ReadCtx): Promise<K.SourceSnapshot> {
  const prev = K.parseCursor(cursor);
  const auth = await authenticate(config, signal);
  signal?.throwIfAborted();
  const [seen, visited] = [new Set<string>(), new Set<string>()];

  const walk = async (rel: string, isRoot: boolean): Promise<void> => {
    if (visited.has(rel)) return;
    visited.add(rel);
    signal?.throwIfAborted();
    let entries: unknown[];
    try {
      entries = await listDir(auth, rel, !isRoot);
    } catch (err) {
      K.rethrowAuth(err);
      if (isRoot) throw err;
      col.fail(extId('dir', auth.repoId, rel), rel || '/', err);
      return;
    }
    const names = new Set<string>();
    const dirId = extId('dir', auth.repoId, rel);
    for (const raw of entries) {
      signal?.throwIfAborted();
      const o = K.asObj(raw, 'seafile directory');
      const [type, name] = [
        K.reqStr(o.type, 'seafile directory'),
        K.reqStr(o.name, 'seafile directory'),
      ];
      if (!isSafeSegment(name, true)) {
        col.failRaw(
          dirId,
          rel || '/',
          'invalid_response',
          `unsafe entry name ${JSON.stringify(name)}`,
        );
        continue;
      }
      if (names.has(name)) {
        col.failRaw(dirId, name, 'invalid_response', `duplicate directory entry ${name}`);
        continue;
      }
      names.add(name);
      const child = rel ? `${rel}/${name}` : name;
      if (type === 'dir') {
        await walk(child, false);
        continue;
      }
      if (type !== 'file') {
        col.failRaw(
          extId('entry', auth.repoId, child),
          name,
          'invalid_response',
          `unknown seafile entry type ${type}`,
        );
        continue;
      }
      const fid = extId('file', auth.repoId, child);
      if (seen.has(fid)) continue;
      const mime = K.mimeOf(name);
      if (!mime) {
        col.failRaw(
          fid,
          name,
          'unsupported_type',
          `unsupported file type ${K.extDot(name) || '(none)'}`,
        );
        continue;
      }
      seen.add(fid);
      const [size, mtime, listedOid] = [
        K.optNum(o.size),
        K.optNum(o.mtime),
        K.optStr(o.id) ?? K.optStr(o.oid),
      ];
      await col.guard(fid, name, signal, async () => {
        const linkRes = await auth.http.raw(
          `/repos/${K.enc(auth.repoId)}/file/?p=${K.enc(absPath(child))}&reuse=1`,
        );
        const linkOid = linkRes.headers.get('oid');
        const linkText = new TextDecoder().decode(
          await K.readBytesCapped(linkRes, 'seafile download link'),
        );
        const linkUrl = K.reqStr(
          K.parseJsonRaw(linkText, 'seafile download link'),
          'seafile download link',
        );
        if (listedOid !== undefined && linkOid === null)
          throw K.itemErr('seafile download link did not return an object ID', 'invalid_response');
        if (listedOid !== undefined && linkOid !== null && linkOid !== listedOid)
          throw K.itemErr(
            'seafile download link object ID differs from the listing',
            'fetch_failed',
            true,
          );
        const dl = await K.fetchChecked(linkUrl, {
          authFailure: 'item',
          ...auth.network,
          ...K.signalOpt(signal),
        });
        const dlOid = dl.headers.get('x-seafile-object-id');
        const bytes = await K.readBytesCapped(dl, 'seafile file');
        if (listedOid !== undefined && dlOid !== null && dlOid !== listedOid)
          throw K.itemErr(
            'seafile downloaded object ID differs from the listing',
            'fetch_failed',
            true,
          );
        if (!bytes.length) throw K.itemErr('seafile file downloaded 0 bytes', 'fetch_failed', true);
        if (size !== undefined && bytes.length !== size)
          throw K.itemErr(
            `seafile file size mismatch: listed ${size}, downloaded ${bytes.length}`,
            'fetch_failed',
            true,
          );
        const parts = [listedOid ?? '', mtime, size].map((v) => (v === undefined ? '' : String(v)));
        col.bin(fid, name, child, bytes, mime, parts.some(Boolean) ? { rev: parts.join(':') } : {});
      });
    }
  };

  for (const root of auth.paths.length ? [...new Set(auth.paths)] : ['']) await walk(root, true);
  return col.snapshot(prev);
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
