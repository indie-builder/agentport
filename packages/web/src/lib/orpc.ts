import { apiContract } from '@agentport/contract';
import { errorCodeForStatus } from '@agentport/contract/errors';
import { isRecord } from '@agentport/core/record';
import { problemSchema } from '@agentport/shared';
import { createORPCClient, ORPCError } from '@orpc/client';
import type { ContractRouterClient } from '@orpc/contract';
import { OpenAPILink } from '@orpc/openapi-client/fetch';
import { loginPath } from './auth-redirect.js';

export type ApiClient = ContractRouterClient<typeof apiContract>;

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

const STATUS_COPY: Record<number, string> = {
  0: '连不上 API 服务，请确认它已启动并检查网络后重试。',
  401: '登录已失效，请重新登录后再试。',
  403: '当前账号没有这个操作的权限，请联系管理员开通。',
};

const CODE_COPY: Record<string, string> = {
  CONFLICT_STALE: '数据已被其他操作修改，请刷新后重试。',
  RATE_LIMITED: '操作太频繁了，请稍等片刻再试。',
};

function codeForStatus(status: number): string {
  if (status === 0) return 'NETWORK_ERROR';
  const code = errorCodeForStatus(status);
  return code === 'INTERNAL_ERROR' && status < 500 ? 'UNKNOWN' : code;
}

export class ApiError extends ORPCError<string, { requestId?: string; retryable: boolean }> {
  readonly retryable: boolean;
  readonly requestId: string | undefined;
  readonly hint: string | undefined;
  readonly path: string | undefined;
  readonly resource: string | undefined;
  readonly resourceId: string | undefined;
  readonly errors: { path: string; message: string }[] | undefined;

  constructor(status: number, message: string, options?: ApiErrorOptions) {
    const retryable = options?.retryable ?? false;
    super(options?.code ?? codeForStatus(status), {
      status,
      message,
      data: {
        retryable,
        ...(options?.requestId === undefined ? {} : { requestId: options.requestId }),
      },
    });
    this.name = 'ApiError';
    this.retryable = retryable;
    this.hint = options?.hint;
    this.path = options?.path;
    this.resource = options?.resource;
    this.resourceId = options?.resourceId;
    this.errors = options?.errors;
    this.requestId = options?.requestId;
  }
}

function errorCopy(error: unknown): string {
  if (!(error instanceof Error) || !error.message) return '请求没有完成，请检查网络后重试。';
  if (error instanceof ApiError) {
    return (
      STATUS_COPY[error.status] ??
      CODE_COPY[error.code] ??
      (error.status >= 500
        ? '服务端暂时无法完成请求，请稍后重试；持续出现时查看服务日志。'
        : error.message)
    );
  }
  return /^HTTP \d{3}$/.test(error.message) ? '请求没有完成，请稍后重试。' : error.message;
}

export function describeError(error: unknown): {
  message: string;
  requestId?: string;
  hint?: string;
} {
  return {
    message: errorCopy(error),
    ...(error instanceof ApiError && error.requestId !== undefined
      ? { requestId: error.requestId }
      : {}),
    ...(error instanceof ApiError && error.hint !== undefined ? { hint: error.hint } : {}),
  };
}

export const errorMessage = (error: unknown): string => describeError(error).message;

function problemToApiError(body: unknown, status?: number): ApiError | null {
  const parsed = problemSchema.safeParse(body);
  if (!parsed.success) return null;
  const { code, message, status: bodyStatus, ...rest } = parsed.data;
  return new ApiError(status ?? bodyStatus, message, { code, ...rest });
}

export async function fetchResponse(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  try {
    return await fetch(input, init);
  } catch (error) {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    if (signal?.aborted || (error as { name?: string } | null)?.name === 'AbortError') throw error;
    throw new ApiError(0, STATUS_COPY[0] ?? '');
  }
}

export async function authenticatedFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const response = await fetchResponse(input, { ...init, credentials: 'include' });
  const url = input instanceof Request ? input.url : String(input);
  if (
    response.status === 401 &&
    !new URL(url, globalThis.location.origin).pathname.startsWith('/api/auth/') &&
    globalThis.location.pathname !== '/login'
  ) {
    const { pathname, search = '', hash = '' } = globalThis.location;
    globalThis.location.assign(loginPath(`${pathname}${search}${hash}`, 'expired'));
    throw new ApiError(401, STATUS_COPY[401] ?? '');
  }
  return response;
}

export async function responseApiError(response: Response): Promise<ApiError> {
  const body: unknown = await response.json().catch((error: unknown) => {
    if ((error as { name?: string } | null)?.name === 'AbortError') throw error;
    return null;
  });
  return (
    problemToApiError(body, response.status) ??
    new ApiError(
      response.status,
      isRecord(body) && typeof body.message === 'string'
        ? body.message
        : response.statusText || `HTTP ${response.status}`,
    )
  );
}

function toApiError(error: unknown): unknown {
  if (error instanceof ApiError || !(error instanceof ORPCError)) return error;
  const data = isRecord(error.data) ? error.data : undefined;
  return new ApiError(error.status, error.message, {
    code: error.code,
    ...(typeof data?.requestId === 'string' ? { requestId: data.requestId } : {}),
    ...(typeof data?.retryable === 'boolean' ? { retryable: data.retryable } : {}),
  });
}

const link = new OpenAPILink(apiContract, {
  url: `${globalThis.location.origin}/api`,
  fetch: authenticatedFetch,
  customErrorResponseBodyDecoder: (body) => problemToApiError(body),
  interceptors: [
    async ({ next, ...options }) => {
      try {
        return await next(options);
      } catch (error) {
        throw toApiError(error);
      }
    },
  ],
});

export const rpc: ApiClient = createORPCClient<ApiClient>(link);
