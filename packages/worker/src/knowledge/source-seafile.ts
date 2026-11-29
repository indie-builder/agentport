import { sha256Hex } from '@agentport/core';
import { z } from 'zod';
import {
  downloadValidatedBinary,
  guardSourceItem,
  requireNonEmpty,
} from './source-connector-kit.js';
import { extensionWithDot, mimeOf } from './source-formats.js';
import {
  type FetchOptions,
  fetchChecked,
  fetchJson,
  SourceItemError as ItemError,
  parseJsonResponse,
  readBytesCapped,
  rethrowAuth,
  type SourceUrlOptions,
  sourceNetworkOptions,
  validateSourceUrl,
} from './source-http.js';
import { assertCanonicalSegments, trimSlash } from './source-paths.js';
import type { SourceConfig, SourceFailure, SourceItem, SourceSnapshot } from './source-types.js';
import { failureOf, parseInitialCursor, signalOption, snapshotOf } from './source-utils.js';

const settingsSchema = z.object({
  repoId: z.string().trim().min(1),
  paths: z.array(z.string()).default([]),
});
const entrySchema = z.object({
  type: z.string(),
  name: z.string(),
  size: z.number().optional(),
  mtime: z.number().optional(),
  id: z.string().optional(),
  oid: z.string().optional(),
});
const listingSchema = z.array(entrySchema);
const downloadLinkSchema = z.string();

type Entry = z.infer<typeof entrySchema>;
type Auth = {
  repoId: string;
  paths: string[];
  apiBase: string;
  origin: string;
  token: string;
  network: Pick<SourceUrlOptions, 'allowLoopback' | 'trustedHosts' | 'nodeEnv'>;
};

function normalizeRelativePath(value: string): string {
  const trimmed = value.replace(/^\/+|\/+$/g, '');
  if (trimmed === '') return '';
  const segments = trimmed.split('/');
  assertCanonicalSegments(segments, `seafile path is not a canonical repo-relative path: ${value}`);
  return segments.join('/');
}

const safeName = (name: string) =>
  name !== '' &&
  name !== '.' &&
  name !== '..' &&
  !name.includes('/') &&
  !name.includes('\\') &&
  !name.includes('\0') &&
  !/%2f|%5c/i.test(name);

const absolutePath = (relative: string) => (relative === '' ? '/' : `/${relative}`);
const pathHash = (relative: string) => sha256Hex(absolutePath(relative));
const fileExternalId = (repoId: string, relative: string) =>
  `seafile:file:${repoId}:${pathHash(relative)}`;
const directoryExternalId = (repoId: string, relative: string) =>
  `seafile:dir:${repoId}:${pathHash(relative)}`;

function revisionOf(entry: Entry): string | undefined {
  const parts = [entry.id ?? entry.oid ?? '', entry.mtime, entry.size].map((value) =>
    value === undefined ? '' : String(value),
  );
  return parts.some((part) => part !== '') ? parts.join(':') : undefined;
}

async function authenticate(config: SourceConfig): Promise<Auth> {
  const settings = settingsSchema.parse(config.settings);
  if (!/^[0-9A-Za-z-]+$/.test(settings.repoId)) {
    throw new Error(`seafile repo ID is invalid: ${settings.repoId}`);
  }
  const paths = settings.paths.map(normalizeRelativePath);
  const network = sourceNetworkOptions(config);
  const site = new URL(await validateSourceUrl(config.url, network));
  if (site.search || site.hash) {
    throw new Error('seafile base URL must not contain a query or fragment');
  }
  const token = requireNonEmpty(
    config.credentials.apiToken,
    'seafile credentials.apiToken is required',
  );
  const root = `${site.origin}${trimSlash(site.pathname)}`;
  const apiBase = /\/api2$/.test(root) ? root : `${root}/api2`;
  return { repoId: settings.repoId, paths, apiBase, origin: site.origin, token, network };
}

function authOptions(
  auth: Auth,
  signal: AbortSignal | undefined,
  itemFailure = false,
): FetchOptions {
  return {
    headers: { authorization: `Bearer ${auth.token}` },
    authOrigin: auth.origin,
    authFailure: itemFailure ? 'item' : 'source',
    ...auth.network,
    ...signalOption(signal),
  };
}

function listDirectory(
  auth: Auth,
  relative: string,
  signal: AbortSignal | undefined,
  itemFailure = false,
): Promise<Entry[]> {
  return fetchJson(
    `${auth.apiBase}/repos/${encodeURIComponent(auth.repoId)}/dir/?p=${encodeURIComponent(absolutePath(relative))}`,
    listingSchema,
    authOptions(auth, signal, itemFailure),
    'seafile directory',
  );
}

async function downloadFile(
  auth: Auth,
  relative: string,
  entry: Entry,
  signal: AbortSignal | undefined,
): Promise<Buffer> {
  const linkUrl = `${auth.apiBase}/repos/${encodeURIComponent(auth.repoId)}/file/?p=${encodeURIComponent(absolutePath(relative))}&reuse=1`;
  const linkResponse = await fetchChecked(linkUrl, authOptions(auth, signal));
  // Seafile 11 sets the authoritative file object ID on the link response, not on the fileserver download.
  const objectId = linkResponse.headers.get('oid');
  const text = new TextDecoder().decode(
    await readBytesCapped(linkResponse, 'seafile download link'),
  );
  const url = parseJsonResponse(text, downloadLinkSchema, 'seafile download link');
  const listedOid = entry.id ?? entry.oid;
  if (listedOid !== undefined && objectId === null) {
    throw new ItemError(
      'seafile download link did not return an object ID',
      'invalid_response',
      false,
    );
  }
  if (listedOid !== undefined && objectId !== null && objectId !== listedOid) {
    throw new ItemError(
      'seafile download link object ID differs from the listing',
      'fetch_failed',
      true,
    );
  }
  const { bytes } = await downloadValidatedBinary({
    url,
    fetchOptions: { authFailure: 'item', ...auth.network, ...signalOption(signal) },
    label: 'seafile file',
    emptyError: new ItemError('seafile file downloaded 0 bytes', 'fetch_failed', true),
    expectedSize: entry.size,
    sizeMismatchError: (actual, expected) =>
      new ItemError(
        `seafile file size mismatch: listed ${expected}, downloaded ${actual}`,
        'fetch_failed',
        true,
      ),
    inspectResponse: (response) => {
      const downloadOid = response.headers.get('x-seafile-object-id');
      if (listedOid !== undefined && downloadOid !== null && downloadOid !== listedOid) {
        throw new ItemError(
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
        new ItemError(
          `unsupported file type ${extensionWithDot(entry.name) || '(none)'}`,
          'unsupported_type',
          false,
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
    entries = await listDirectory(auth, relative, signal, !isRoot);
  } catch (err) {
    rethrowAuth(err);
    if (isRoot) throw err;
    failures.push(
      failureOf(directoryExternalId(auth.repoId, relative), relative === '' ? '/' : relative, err),
    );
    return;
  }

  const names = new Set<string>();
  for (const entry of entries) {
    signal?.throwIfAborted();
    if (!safeName(entry.name)) {
      failures.push(
        failureOf(
          directoryExternalId(auth.repoId, relative),
          relative === '' ? '/' : relative,
          new ItemError(
            `unsafe entry name ${JSON.stringify(entry.name)}`,
            'invalid_response',
            false,
          ),
        ),
      );
      continue;
    }
    if (names.has(entry.name)) {
      failures.push(
        failureOf(
          directoryExternalId(auth.repoId, relative),
          entry.name,
          new ItemError(`duplicate directory entry ${entry.name}`, 'invalid_response', false),
        ),
      );
      continue;
    }
    names.add(entry.name);
    const child = relative === '' ? entry.name : `${relative}/${entry.name}`;
    if (entry.type === 'dir') {
      await walk(auth, child, items, failures, seen, visited, signal, false);
    } else if (entry.type === 'file') {
      await emitFile(auth, child, entry, items, failures, seen, signal);
    } else {
      failures.push(
        failureOf(
          `seafile:entry:${auth.repoId}:${pathHash(child)}`,
          entry.name,
          new ItemError(`unknown seafile entry type ${entry.type}`, 'invalid_response', false),
        ),
      );
    }
  }
}

export async function readSeafile(
  config: SourceConfig,
  cursor: Record<string, unknown> | undefined,
  signal: AbortSignal | undefined,
): Promise<SourceSnapshot> {
  const previous = parseInitialCursor(cursor);
  const auth = await authenticate(config);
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
  const auth = await authenticate(config);
  signal?.throwIfAborted();
  const ping = await fetchChecked(`${auth.apiBase}/auth/ping/`, authOptions(auth, signal));
  await readBytesCapped(ping, 'seafile ping');
  for (const root of auth.paths.length === 0 ? [''] : [...new Set(auth.paths)]) {
    await listDirectory(auth, root, signal);
    signal?.throwIfAborted();
  }
}
