import { sha256Hex } from '@agentport/core';
import { z } from 'zod';
import {
  createOriginClient,
  downloadValidatedBinary,
  errItem,
  extensionWithDot,
  failureOf,
  guardSourceItem,
  isSafeSegment,
  mimeOf,
  optString,
  parseInitialCursor,
  parseJsonResponse,
  readBytesCapped,
  requireNonEmpty,
  rethrowAuth,
  type SourceConfig,
  type SourceFailure,
  type SourceItem,
  type SourceSnapshot,
  signalOption,
  snapshotOf,
  sourceNetworkOptions,
  validateSiteUrl,
} from './source-connector-kit.js';
import { assertCanonicalSegments } from './source-paths.js';

const settingsSchema = z.object({
  repoId: z.string().trim().min(1),
  paths: z.array(z.string()).default([]),
});
const entrySchema = z.object({
  type: z.string(),
  name: z.string(),
  size: z.number().optional(),
  mtime: z.number().optional(),
  id: optString,
  oid: optString,
});
const listingSchema = z.array(entrySchema);
const downloadLinkSchema = z.string();

type Entry = z.infer<typeof entrySchema>;
type Auth = Awaited<ReturnType<typeof authenticate>>;

function normalizeRelativePath(value: string): string {
  const trimmed = value.replace(/^\/+|\/+$/g, '');
  if (trimmed === '') return '';
  const segments = trimmed.split('/');
  assertCanonicalSegments(segments, `seafile path is not a canonical repo-relative path: ${value}`);
  return segments.join('/');
}

const absolutePath = (relative: string) => (relative === '' ? '/' : `/${relative}`);
const pathHash = (relative: string) => sha256Hex(absolutePath(relative));
const fileExternalId = (repoId: string, relative: string) =>
  `seafile:file:${repoId}:${pathHash(relative)}`;
const directoryExternalId = (repoId: string, relative: string) =>
  `seafile:dir:${repoId}:${pathHash(relative)}`;

function revisionOf(entry: Entry): string | undefined {
  const parts = [entry.id ?? entry.oid ?? '', entry.mtime, entry.size].map((v) =>
    v === undefined ? '' : String(v),
  );
  return parts.some((part) => part !== '') ? parts.join(':') : undefined;
}

async function authenticate(config: SourceConfig, signal: AbortSignal | undefined) {
  const settings = settingsSchema.parse(config.settings);
  if (!/^[0-9A-Za-z-]+$/.test(settings.repoId))
    throw new Error(`seafile repo ID is invalid: ${settings.repoId}`);
  const paths = settings.paths.map(normalizeRelativePath);
  const { base: root } = await validateSiteUrl(config.url, config, 'seafile');
  const token = requireNonEmpty(
    config.credentials.apiToken,
    'seafile credentials.apiToken is required',
  );
  const network = sourceNetworkOptions(config);
  const api = createOriginClient(
    /\/api2$/.test(root) ? root : `${root}/api2`,
    { authorization: `Bearer ${token}` },
    network,
    signal,
    'source',
  );
  return { repoId: settings.repoId, paths, network, api };
}

const listDirectory = (auth: Auth, relative: string, itemFailure = false) =>
  auth.api.json(
    `/repos/${encodeURIComponent(auth.repoId)}/dir/?p=${encodeURIComponent(absolutePath(relative))}`,
    listingSchema,
    'seafile directory',
    itemFailure ? { authFailure: 'item' } : undefined,
  );

async function downloadFile(
  auth: Auth,
  relative: string,
  entry: Entry,
  signal: AbortSignal | undefined,
): Promise<Buffer> {
  const linkResponse = await auth.api.fetch(
    `/repos/${encodeURIComponent(auth.repoId)}/file/?p=${encodeURIComponent(absolutePath(relative))}&reuse=1`,
  );
  // Seafile 11 sets the authoritative file object ID on the link response, not on the fileserver download.
  const objectId = linkResponse.headers.get('oid');
  const url = parseJsonResponse(
    new TextDecoder().decode(await readBytesCapped(linkResponse, 'seafile download link')),
    downloadLinkSchema,
    'seafile download link',
  );
  const listedOid = entry.id ?? entry.oid;
  if (listedOid !== undefined && objectId === null)
    throw errItem('seafile download link did not return an object ID', 'invalid_response');
  if (listedOid !== undefined && objectId !== null && objectId !== listedOid)
    throw errItem('seafile download link object ID differs from the listing', 'fetch_failed', true);
  const { bytes } = await downloadValidatedBinary({
    url,
    fetchOptions: { authFailure: 'item', ...auth.network, ...signalOption(signal) },
    label: 'seafile file',
    emptyError: errItem('seafile file downloaded 0 bytes', 'fetch_failed', true),
    expectedSize: entry.size,
    sizeMismatchError: (actual, expected) =>
      errItem(
        `seafile file size mismatch: listed ${expected}, downloaded ${actual}`,
        'fetch_failed',
        true,
      ),
    inspectResponse: (response) => {
      const downloadOid = response.headers.get('x-seafile-object-id');
      if (listedOid !== undefined && downloadOid !== null && downloadOid !== listedOid) {
        throw errItem(
          'seafile downloaded object ID differs from the listing',
          'fetch_failed',
          true,
        );
      }
    },
  });
  return bytes;
}

async function emitFile(
  auth: Auth,
  relative: string,
  entry: Entry,
  items: SourceItem[],
  failures: SourceFailure[],
  seen: Set<string>,
  signal: AbortSignal | undefined,
): Promise<void> {
  const externalId = fileExternalId(auth.repoId, relative);
  if (seen.has(externalId)) return;
  const mime = mimeOf(entry.name, undefined);
  if (!mime) {
    failures.push(
      failureOf(
        externalId,
        entry.name,
        errItem(
          `unsupported file type ${extensionWithDot(entry.name) || '(none)'}`,
          'unsupported_type',
        ),
      ),
    );
    return;
  }
  seen.add(externalId);
  await guardSourceItem(failures, externalId, entry.name, signal, async () => {
    const bytes = await downloadFile(auth, relative, entry, signal);
    const revision = revisionOf(entry);
    items.push({
      externalId,
      title: entry.name,
      path: relative,
      sourceUrl: '',
      content: '',
      bytes,
      mimeType: mime,
      ...(revision === undefined ? {} : { revision }),
    });
  });
}

async function walk(
  auth: Auth,
  relative: string,
  items: SourceItem[],
  failures: SourceFailure[],
  seen: Set<string>,
  visited: Set<string>,
  signal: AbortSignal | undefined,
  isRoot: boolean,
): Promise<void> {
  if (visited.has(relative)) return;
  visited.add(relative);
  signal?.throwIfAborted();
  let entries: Entry[];
  try {
    entries = await listDirectory(auth, relative, !isRoot);
  } catch (err) {
    rethrowAuth(err);
    if (isRoot) throw err;
    failures.push(
      failureOf(directoryExternalId(auth.repoId, relative), relative === '' ? '/' : relative, err),
    );
    return;
  }
  const names = new Set<string>();
  const dirId = directoryExternalId(auth.repoId, relative);
  for (const entry of entries) {
    signal?.throwIfAborted();
    if (!isSafeSegment(entry.name, true)) {
      failures.push(
        failureOf(
          dirId,
          relative === '' ? '/' : relative,
          errItem(`unsafe entry name ${JSON.stringify(entry.name)}`, 'invalid_response'),
        ),
      );
      continue;
    }
    if (names.has(entry.name)) {
      failures.push(
        failureOf(
          dirId,
          entry.name,
          errItem(`duplicate directory entry ${entry.name}`, 'invalid_response'),
        ),
      );
      continue;
    }
    names.add(entry.name);
    const child = relative === '' ? entry.name : `${relative}/${entry.name}`;
    if (entry.type === 'dir')
      await walk(auth, child, items, failures, seen, visited, signal, false);
    else if (entry.type === 'file')
      await emitFile(auth, child, entry, items, failures, seen, signal);
    else
      failures.push(
        failureOf(
          `seafile:entry:${auth.repoId}:${pathHash(child)}`,
          entry.name,
          errItem(`unknown seafile entry type ${entry.type}`, 'invalid_response'),
        ),
      );
  }
}

export async function readSeafile(
  config: SourceConfig,
  cursor: Record<string, unknown> | undefined,
  signal: AbortSignal | undefined,
): Promise<SourceSnapshot> {
  const previous = parseInitialCursor(cursor);
  const auth = await authenticate(config, signal);
  signal?.throwIfAborted();
  const items: SourceItem[] = [];
  const failures: SourceFailure[] = [];
  const seen = new Set<string>();
  const visited = new Set<string>();
  for (const root of auth.paths.length === 0 ? [''] : [...new Set(auth.paths)]) {
    await walk(auth, root, items, failures, seen, visited, signal, true);
  }
  return snapshotOf(items, failures, previous);
}

export async function probeSeafile(
  config: SourceConfig,
  signal: AbortSignal | undefined,
): Promise<void> {
  const auth = await authenticate(config, signal);
  signal?.throwIfAborted();
  await readBytesCapped(await auth.api.fetch('/auth/ping/'), 'seafile ping');
  for (const root of auth.paths.length === 0 ? [''] : [...new Set(auth.paths)]) {
    await listDirectory(auth, root);
    signal?.throwIfAborted();
  }
}
