import { sha256Hex } from '@agentport/core';
import {
  authenticateNextcloud,
  type DavEntry,
  type DavResult,
  davUrl,
  type NextcloudAuth,
  propfind,
  relativeFromHref,
  requireSelf,
} from './nextcloud-dav.js';
import { downloadValidatedBinary, guardSourceItem } from './source-connector-kit.js';
import { extensionForMime, extensionWithDot, mimeOf } from './source-formats.js';
import { type FetchOptions, SourceItemError as ItemError } from './source-http.js';
import type { SourceConfig, SourceFailure, SourceItem, SourceSnapshot } from './source-types.js';
import { failureOf, parseInitialCursor, signalOption, snapshotOf } from './source-utils.js';

const stripWeak = (etag: string) => etag.trim().replace(/^W\//i, '');

function strongEtag(etag: string | undefined): string | undefined {
  const value = etag?.trim();
  return value === undefined || value === '' || /^W\//i.test(value) ? undefined : value;
}

function titleOf(relative: string, mime: string | undefined): string {
  const name = relative.slice(relative.lastIndexOf('/') + 1);
  if (extensionWithDot(name)) return name;
  const extension = extensionForMime(mime);
  return extension ? `${name}.${extension}` : name;
}

function downloadOptions(
  auth: NextcloudAuth,
  etag: string | undefined,
  signal: AbortSignal | undefined,
): FetchOptions {
  return {
    headers: {
      authorization: auth.authorization,
      ...(etag === undefined ? {} : { 'if-match': etag }),
    },
    authOrigin: auth.origin,
    authFailure: 'item',
    ...auth.network,
    ...signalOption(signal),
  };
}

async function revalidate(
  auth: NextcloudAuth,
  relative: string,
  listed: DavEntry,
  signal: AbortSignal | undefined,
): Promise<void> {
  const self = requireSelf(await propfind(auth, relative, '0', signal, true), auth, relative);
  if (self.id !== listed.id) {
    throw new ItemError('nextcloud file changed identity during download', 'fetch_failed', true);
  }
  if (listed.etag !== undefined && self.etag !== undefined) {
    if (stripWeak(listed.etag) !== stripWeak(self.etag)) {
      throw new ItemError('nextcloud file changed during download', 'fetch_failed', true);
    }
    return;
  }
  if (
    listed.modified !== undefined &&
    listed.size !== undefined &&
    self.modified !== undefined &&
    self.size !== undefined
  ) {
    if (listed.size !== self.size || listed.modified !== self.modified) {
      throw new ItemError(
        'nextcloud file fingerprint changed during download',
        'fetch_failed',
        true,
      );
    }
    return;
  }
  throw new ItemError('nextcloud file has no comparable validator', 'fetch_failed', true);
}

async function emitFile(
  auth: NextcloudAuth,
  relative: string,
  listed: DavEntry,
  items: SourceItem[],
  failures: SourceFailure[],
  signal: AbortSignal | undefined,
): Promise<void> {
  const externalId = `nextcloud:file:${listed.id}`;
  const mime = mimeOf(relative.slice(relative.lastIndexOf('/') + 1), listed.contentType);
  const title = titleOf(relative, mime);
  if (!mime) {
    failures.push(
      failureOf(
        externalId,
        title,
        new ItemError(
          `unsupported file type ${extensionWithDot(title) || '(none)'}`,
          'unsupported_type',
          false,
        ),
      ),
    );
    return;
  }
  const ifMatch = strongEtag(listed.etag);
  await guardSourceItem(failures, externalId, title, signal, async () => {
    const { bytes, response } = await downloadValidatedBinary({
      url: davUrl(auth, relative),
      fetchOptions: downloadOptions(auth, ifMatch, signal),
      label: 'nextcloud file',
      emptyError: new ItemError('nextcloud file downloaded 0 bytes', 'fetch_failed', true),
      expectedSize: listed.size,
      sizeMismatchError: (actual, expected) =>
        new ItemError(
          `nextcloud file size mismatch: listed ${expected}, downloaded ${actual}`,
          'fetch_failed',
          true,
        ),
    });
    const responseEtag = response.headers.get('etag') ?? undefined;
    const responseStrong = strongEtag(responseEtag);
    if (
      listed.etag !== undefined &&
      responseEtag !== undefined &&
      stripWeak(listed.etag) !== stripWeak(responseEtag)
    ) {
      throw new ItemError('nextcloud download ETag differs from the listing', 'fetch_failed', true);
    }
    if (ifMatch === undefined || responseStrong === undefined || ifMatch !== responseStrong) {
      await revalidate(auth, relative, listed, signal);
    }
    const revision =
      listed.etag ??
      (listed.modified === undefined ? undefined : `${listed.modified}:${listed.size ?? ''}`);
    items.push({
      externalId,
      title,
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
  auth: NextcloudAuth,
  relative: string,
  items: SourceItem[],
  failures: SourceFailure[],
  visited: Set<string>,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (visited.has(relative)) return;
  visited.add(relative);
  signal?.throwIfAborted();

  const isRoot = relative === auth.relative;
  let results: DavResult[];
  try {
    results = await propfind(auth, relative, '1', signal, !isRoot);
  } catch (error) {
    if (isRoot) throw error;
    signal?.throwIfAborted();
    failures.push(failureOf(`nextcloud:dir:${sha256Hex(relative).slice(0, 16)}`, relative, error));
    return;
  }
  if (!requireSelf(results, auth, relative).collection) {
    throw new Error('nextcloud directory stopped being a collection');
  }
  const request = davUrl(auth, relative);
  const seenChildren = new Set<string>();
  for (const result of results) {
    signal?.throwIfAborted();
    if (!result.ok) {
      if (result.href === undefined) {
        failures.push(
          failureOf(`nextcloud:path:${sha256Hex(relative).slice(0, 16)}`, relative, result.error),
        );
        continue;
      }
      const child = relativeFromHref(result.href, auth, request, relative);
      if (child === relative) throw result.error;
      failures.push(
        failureOf(`nextcloud:path:${sha256Hex(child).slice(0, 16)}`, child, result.error),
      );
      continue;
    }
    const entry = result.entry;
    const child = relativeFromHref(entry.href, auth, request, relative);
    if (child === relative) continue;
    if (seenChildren.has(child)) {
      failures.push(
        failureOf(
          `nextcloud:path:${sha256Hex(child).slice(0, 16)}`,
          child,
          new ItemError(`duplicate DAV response for ${child}`, 'invalid_response', false),
        ),
      );
      continue;
    }
    seenChildren.add(child);
    if (!entry.collection && entry.size === undefined) {
      failures.push(
        failureOf(
          `nextcloud:file:${entry.id}`,
          child,
          new ItemError('nextcloud file response is missing its size', 'invalid_response', false),
        ),
      );
      continue;
    }
    if (entry.collection) {
      await walk(auth, child, items, failures, visited, signal);
    } else {
      await emitFile(auth, child, entry, items, failures, signal);
    }
  }
}

export async function readNextcloud(
  config: SourceConfig,
  cursor: Record<string, unknown> | undefined,
  signal: AbortSignal | undefined,
): Promise<SourceSnapshot> {
  const previous = parseInitialCursor(cursor);
  const auth = await authenticateNextcloud(config);
  signal?.throwIfAborted();

  const self = requireSelf(await propfind(auth, auth.relative, '0', signal), auth, auth.relative);
  if (!self.collection) throw new Error('nextcloud range path is not a directory');

  const items: SourceItem[] = [];
  const failures: SourceFailure[] = [];
  await walk(auth, auth.relative, items, failures, new Set(), signal);
  return snapshotOf(items, failures, previous);
}

export async function probeNextcloud(
  config: SourceConfig,
  signal: AbortSignal | undefined,
): Promise<void> {
  const auth = await authenticateNextcloud(config);
  signal?.throwIfAborted();
  const self = requireSelf(await propfind(auth, auth.relative, '0', signal), auth, auth.relative);
  if (!self.collection) throw new Error('nextcloud range path is not a directory');
  const firstLayer = await propfind(auth, auth.relative, '1', signal);
  if (!requireSelf(firstLayer, auth, auth.relative).collection) {
    throw new Error('nextcloud directory stopped being a collection');
  }
  const failed = firstLayer.find((result) => !result.ok);
  if (failed !== undefined && !failed.ok) throw failed.error;
}
