import type { apiContract } from '@agentport/contract';
import { COMMON_ERROR_STATUSES, createORPCClient, ORPCError, ResponseError } from '@orpc/client';
import type { RouterContractClient } from '@orpc/contract';
import { OpenAPILink } from '@orpc/openapi/fetch';
import { errorCodes, orpcRoutes, statusErrorCodes } from 'virtual:orpc-routes';

import { loginPath } from './auth-redirect.js';

export type ApiClient = RouterContractClient<typeof apiContract>;

const ERROR_CODE_SET = new Set(errorCodes);

interface ApiErrorOptions {
  code?: string | undefined;
  retryable?: boolean | undefined;
  requestId?: string | undefined;
  hint?: string | undefined;
  path?: string | undefined;
  resource?: string | undefined;
  resourceId?: string | undefined;
  errors?: { path: string; message: string }[] | undefined;
}

const codeForStatus = (s: number) => {
  if (s === 0) return 'NETWORK_ERROR';
  const c = statusErrorCodes[s] ?? 'INTERNAL_ERROR';
  return c === 'INTERNAL_ERROR' && s < 500 ? 'UNKNOWN' : c;
};

export class ApiError extends ORPCError<string, { requestId?: string; retryable: boolean }> {
  readonly status: number;
  readonly retryable: boolean;
  readonly requestId: string | undefined;
  readonly hint: string | undefined;
  readonly path: string | undefined;
  readonly resource: string | undefined;
  readonly resourceId: string | undefined;
  readonly errors: { path: string; message: string }[] | undefined;

  constructor(status: number, message: string, o?: ApiErrorOptions) {
    const retryable = o?.retryable ?? false;
    super(o?.code ?? codeForStatus(status), {
      message,
      data: { retryable, ...(o?.requestId === undefined ? {} : { requestId: o.requestId }) },
    });
    Object.defineProperty(this, 'name', { value: 'ApiError', configurable: true });
    this.status = status;
    this.retryable = retryable;
    this.hint = o?.hint;
    this.path = o?.path;
    this.resource = o?.resource;
    this.resourceId = o?.resourceId;
    this.errors = o?.errors;
    this.requestId = o?.requestId;
  }
}

function errorCopy(e: unknown): string {
  if (!(e instanceof Error) || !e.message) return '请求没有完成，请检查网络后重试。';
  if (e instanceof ApiError) {
    if (e.status === 0) return '连不上 API 服务，请确认它已启动并检查网络后重试。';
    if (e.status === 401) return '登录已失效，请重新登录后再试。';
    if (e.status === 403) return '当前账号没有这个操作的权限，请联系管理员开通。';
    if (e.code === 'CONFLICT_STALE') return '数据已被其他操作修改，请刷新后重试。';
    if (e.code === 'RATE_LIMITED') return '操作太频繁了，请稍等片刻再试。';
    if (e.status < 500 && e.message) return e.message;
    if (e.status >= 500) return '服务端暂时无法完成请求，请稍后重试；持续出现时查看服务日志。';
  }
  return /^HTTP \d{3}$/.test(e.message) ? '请求没有完成，请稍后重试。' : e.message;
}

export function describeError(error: unknown): {
  message: string;
  requestId?: string;
  hint?: string;
} {
  return {
    message: errorCopy(error),
    ...(error instanceof ApiError && error.requestId !== undefined ? { requestId: error.requestId } : {}),
    ...(error instanceof ApiError && error.hint !== undefined ? { hint: error.hint } : {}),
  };
}

export const errorMessage = (error: unknown): string => describeError(error).message;

const isOptStr = (v: unknown): v is string | undefined => v === undefined || typeof v === 'string';

function parseFieldErrors(v: unknown): { path: string; message: string }[] | undefined | null {
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) return null;
  const out: { path: string; message: string }[] = [];
  for (const item of v) {
    if (typeof item !== 'object' || item === null) return null;
    const r = item as Record<string, unknown>;
    if (typeof r.path !== 'string' || typeof r.message !== 'string') return null;
    out.push({ path: r.path, message: r.message });
  }
  return out;
}

function problemToApiError(body: unknown, status?: number): ApiError | null {
  if (typeof body !== 'object' || body === null) return null;
  const r = body as Record<string, unknown>;
  if (
    typeof r.code !== 'string' ||
    !ERROR_CODE_SET.has(r.code) ||
    typeof r.message !== 'string' ||
    typeof r.requestId !== 'string' ||
    typeof r.status !== 'number' ||
    !Number.isInteger(r.status) ||
    typeof r.retryable !== 'boolean' ||
    !isOptStr(r.path) ||
    !isOptStr(r.resource) ||
    !isOptStr(r.resourceId) ||
    !isOptStr(r.hint) ||
    !isOptStr(r.docUrl)
  )
    return null;
  const errors = parseFieldErrors(r.errors);
  if (errors === null) return null;
  return new ApiError(status ?? r.status, r.message, {
    code: r.code,
    requestId: r.requestId,
    retryable: r.retryable,
    ...(r.path !== undefined ? { path: r.path } : {}),
    ...(r.resource !== undefined ? { resource: r.resource } : {}),
    ...(r.resourceId !== undefined ? { resourceId: r.resourceId } : {}),
    ...(r.hint !== undefined ? { hint: r.hint } : {}),
    ...(errors !== undefined ? { errors } : {}),
  });
}

export async function fetchResponse(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(input, init);
  } catch (e) {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    if (signal?.aborted || (e as { name?: string } | null)?.name === 'AbortError') throw e;
    throw new ApiError(0, '连不上 API 服务，请确认它已启动并检查网络后重试。');
  }
}

export async function authenticatedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const res = await fetchResponse(input, { ...init, credentials: 'include' });
  const url = input instanceof Request ? input.url : String(input);
  if (
    res.status === 401 &&
    !new URL(url, globalThis.location.origin).pathname.startsWith('/api/auth/') &&
    globalThis.location.pathname !== '/login'
  ) {
    const loc = globalThis.location;
    loc.assign(loginPath(`${loc.pathname}${loc.search ?? ''}${loc.hash ?? ''}`, 'expired'));
    throw new ApiError(401, '登录已失效，请重新登录后再试。');
  }
  return res;
}

export async function responseApiError(res: Response): Promise<ApiError> {
  const body: unknown = await res.json().catch((e: unknown) => {
    if ((e as { name?: string } | null)?.name === 'AbortError') throw e;
    return null;
  });
  const msg =
    typeof body === 'object' && body !== null && 'message' in body && typeof body.message === 'string'
      ? body.message
      : res.statusText || `HTTP ${res.status}`;
  return problemToApiError(body, res.status) ?? new ApiError(res.status, msg);
}

function toApiError(e: unknown): unknown {
  if (e instanceof ApiError) return e;
  if (e instanceof ORPCError) {
    const d = typeof e.data === 'object' && e.data !== null ? (e.data as Record<string, unknown>) : {};
    const status =
      e.cause instanceof ResponseError
        ? e.cause.response.status
        : Object.hasOwn(COMMON_ERROR_STATUSES, e.code)
          ? COMMON_ERROR_STATUSES[e.code as keyof typeof COMMON_ERROR_STATUSES]
          : 500;
    return new ApiError(status, e.message, {
      code: e.code,
      ...(typeof d.requestId === 'string' ? { requestId: d.requestId } : {}),
      ...(typeof d.retryable === 'boolean' ? { retryable: d.retryable } : {}),
    });
  }
  if (e instanceof ResponseError) return new ApiError(e.response.status, e.message);
  return e;
}

export const rpc: ApiClient = createORPCClient<ApiClient>(
  new OpenAPILink(orpcRoutes, {
    origin: globalThis.location?.origin ?? 'http://localhost',
    url: '/api',
    fetch: authenticatedFetch,
    errorResponseContentType: 'application/problem+json',
    errorResponseBodyDecoder: (body, response, defaultError) =>
      problemToApiError(body, response.status) ?? defaultError(),
    interceptors: [
      async (options) => {
        try {
          return await options.next();
        } catch (e) {
          throw toApiError(e);
        }
      },
    ],
  }),
);
