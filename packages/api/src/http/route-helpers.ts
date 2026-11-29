import { fail, NOT_FOUND_MESSAGES, type NotFoundResource, notFound } from '@agentport/core';
import type {
  AccessResource,
  CursorPage,
  PermissionId,
  ResourceAccessLevel,
  ResourceKind,
} from '@agentport/shared';
import { assertZipContentType } from '../lib/package-zip.js';
import { authorizeObject, authorizeResourceAccess } from './access.js';
import { attachmentResponse } from './attachment.js';
import type { HttpContext, RequestContext } from './context.js';
import { OBJECT_MISSING_MESSAGE, PAYLOAD_TOO_LARGE_MESSAGE } from './errors.js';
import { requireCursorPage } from './pagination.js';

export type SerializedDates<T> = {
  [K in keyof T]: T[K] extends infer V ? (V extends Date ? string : V) : never;
};

export function serializeDates<T extends object>(row: T): SerializedDates<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) out[k] = v instanceof Date ? v.toISOString() : v;
  return out as SerializedDates<T>;
}

export function mapCursorPage<T, R>(page: CursorPage<T> | null, map: (item: T) => R) {
  const valid = requireCursorPage(page);
  return { items: valid.items.map(map), nextCursor: valid.nextCursor };
}

export function loadOrNotFound<T>(
  row: T | null | undefined,
  resource: NotFoundResource,
  id?: string,
): T {
  if (row === null || row === undefined) {
    if (id === undefined) notFound(resource);
    notFound(resource, undefined, id);
  }
  return row;
}

type NotFoundTarget =
  | { resource: NotFoundResource; message?: string | undefined }
  | { resource?: undefined; message: string };

export async function loadAuthorizedResource<
  T extends { id: string; ownerBusinessId: string | null },
>(
  options: NotFoundTarget & {
    context: RequestContext;
    load: () => Promise<T | null | undefined>;
    permissionId: PermissionId;
    kind: ResourceKind;
    level: ResourceAccessLevel;
  },
): Promise<T>;
export async function loadAuthorizedResource<T>(
  options: NotFoundTarget & {
    context: RequestContext;
    load: () => Promise<T | null | undefined>;
    permissionId: PermissionId;
    object: (row: T) => AccessResource;
  },
): Promise<T>;
export async function loadAuthorizedResource<T>(
  options: NotFoundTarget & {
    context: RequestContext;
    load: () => Promise<T | null | undefined>;
    permissionId: PermissionId;
    kind?: ResourceKind | undefined;
    level?: ResourceAccessLevel | undefined;
    object?: ((row: T) => AccessResource) | undefined;
  },
): Promise<T> {
  const row = await options.load();
  const notFoundMessage =
    options.message ??
    (options.resource === undefined
      ? OBJECT_MISSING_MESSAGE
      : NOT_FOUND_MESSAGES[options.resource]);
  if (row === null || row === undefined) {
    if (options.resource !== undefined) notFound(options.resource, options.message);
    fail('NOT_FOUND', notFoundMessage);
  }
  if (options.object !== undefined) {
    await authorizeObject(
      options.context,
      options.permissionId,
      options.object(row),
      notFoundMessage,
      options.resource,
    );
    return row;
  }
  if (options.kind === undefined || options.level === undefined) {
    throw new Error('loadAuthorizedResource requires kind and level or object');
  }
  if (
    typeof row !== 'object' ||
    !('id' in row) ||
    typeof row.id !== 'string' ||
    !('ownerBusinessId' in row) ||
    (row.ownerBusinessId !== null && typeof row.ownerBusinessId !== 'string')
  ) {
    throw new Error('loadAuthorizedResource requires { id, ownerBusinessId } row');
  }
  await authorizeResourceAccess(
    options.context,
    options.permissionId,
    {
      kind: options.kind,
      resourceId: row.id,
      ownerBusinessId: row.ownerBusinessId,
      level: options.level,
    },
    notFoundMessage,
    options.resource,
  );
  return row;
}

export const zipDownloadResponse = (bytes: Uint8Array, filename: string): Response =>
  attachmentResponse(bytes, filename, 'application/zip');

export async function readZipUpload(request: Request, maxBytes: number): Promise<Buffer> {
  assertZipContentType(request);
  const bytes = Buffer.from(await request.arrayBuffer());
  if (bytes.byteLength > maxBytes) fail('PAYLOAD_TOO_LARGE', PAYLOAD_TOO_LARGE_MESSAGE);
  return bytes;
}

export function beginSse(
  c: HttpContext,
  timeout: (request: Request, seconds: number) => void,
): void {
  timeout(c.req.raw, 0);
  c.header('Cache-Control', 'no-cache, no-transform');
  c.header('X-Accel-Buffering', 'no');
}
