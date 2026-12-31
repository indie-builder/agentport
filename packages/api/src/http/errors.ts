import { errorCodeForStatus } from '@agentport/contract/errors';
import { AppError, fail, isAppError } from '@agentport/core';
import { isFkViolation, isPgCode } from '@agentport/db';
import { ERROR_META, type ErrorCode, type Problem, problemSchema } from '@agentport/shared';
import { COMMON_ERROR_STATUSES, ORPCError, ValidationError } from '@orpc/server';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';

export { AppError, isAppError } from '@agentport/core';
export { isFkViolation, isPgCode };

export const PAYLOAD_TOO_LARGE_MESSAGE = '请求体超出大小限制，请减少内容后重试';
export const FORBIDDEN_MESSAGE = '没有该操作的权限';
export const OBJECT_MISSING_MESSAGE = '对象不存在';
export const RUN_NOT_FOUND_MESSAGE = '运行不存在，可能已被删除';
export const INVALID_REQUEST_MESSAGE = '请求无效';
export const INVALID_JSON_BODY_MESSAGE = '请求体必须是有效 JSON';
export const SERVICE_UNAVAILABLE_MESSAGE = '服务暂时不可用，请稍后重试';
export const NOT_LOGGED_IN_MESSAGE = '请先登录';
export const ACCOUNT_DISABLED_MESSAGE = '账户已停用';
export const INVALID_BEARER_TOKEN_MESSAGE = '无效的访问令牌';
export const MCP_JSON_INVALID_MESSAGE = '.mcp.json 不是合法 JSON';
export const EVAL_RUN_MISSING_MESSAGE = '评估运行不存在，可能已被清理；请刷新列表';
export const CHANNEL_NOT_FOUND_MESSAGE = '频道不存在';
export const CHANNEL_MEMBER_MISSING_MESSAGE = '频道不存在或你不是频道成员';
export const RUN_NOT_IN_CHANNEL_MESSAGE = '运行不存在或不属于该频道';

const isErrorCode = (code: string): code is ErrorCode => Object.hasOwn(ERROR_META, code);
const issuePath = (path: readonly (PropertyKey | { key: PropertyKey })[]) =>
  `/${path
    .map((p) =>
      String(typeof p === 'object' ? p.key : p)
        .replaceAll('~', '~0')
        .replaceAll('/', '~1'),
    )
    .join('/')}`;
const PROBLEM_CORE_FIELDS = new Set<string>(Object.keys(problemSchema.shape));

export function rethrowConflict(
  err: unknown,
  uniqueMessage: string,
  reference?: { code: 'INVALID_INPUT' | 'INVALID_REFERENCE'; message: string },
): never {
  if (isPgCode(err, '23505')) fail('CONFLICT', uniqueMessage);
  if (reference !== undefined && isPgCode(err, '23503')) fail(reference.code, reference.message);
  throw err;
}

function findAggregateMatch(
  error: AggregateError,
  seen = new Set<unknown>(),
): { appError: AppError; source: unknown } | null {
  if (seen.has(error)) return null;
  seen.add(error);
  let directInternal: { appError: AppError; source: unknown } | null = null;
  for (const item of error.errors) {
    if (item instanceof AggregateError) {
      const nested = findAggregateMatch(item, seen);
      if (nested && nested.appError.code !== 'INTERNAL_ERROR') return nested;
      directInternal ??= nested;
      continue;
    }
    if (isAppError(item)) {
      if (item.code !== 'INTERNAL_ERROR') return { appError: item, source: item };
      directInternal ??= { appError: item, source: item };
      continue;
    }
    const mapped = toAppError(item);
    if (mapped.code !== 'INTERNAL_ERROR') return { appError: mapped, source: item };
  }
  return directInternal;
}

function aggregateToAppError(error: AggregateError): AppError {
  const match = findAggregateMatch(error);
  if (match) {
    const m = match.appError;
    return new AppError(m.code, m.message, {
      retryable: m.retryable,
      ...(m.path !== undefined && { path: m.path }),
      ...(m.resource !== undefined && { resource: m.resource }),
      ...(m.resourceId !== undefined && { resourceId: m.resourceId }),
      ...(m.hint !== undefined && { hint: m.hint }),
      ...(m.extra !== undefined && { extra: m.extra }),
      cause: error,
    });
  }
  return new AppError('INTERNAL_ERROR', error.message || 'Internal server error', {
    cause: error,
    extra: { errorCount: error.errors.length },
  });
}

export function toAppError(error: unknown): AppError {
  if (isAppError(error)) return error;
  if (error instanceof AggregateError) return aggregateToAppError(error);
  if (error instanceof z.ZodError) {
    const first = error.issues[0];
    return new AppError('INVALID_INPUT', first?.message ?? INVALID_REQUEST_MESSAGE, {
      ...(first === undefined ? {} : { path: issuePath(first.path) }),
      cause: error,
    });
  }
  if (error instanceof ORPCError) {
    if (error.code === 'INTERNAL_SERVER_ERROR' && error.cause instanceof ValidationError)
      return new AppError('RESPONSE_INVALID', 'response did not match its schema', { cause: error });
    if (isErrorCode(error.code)) return new AppError(error.code, error.message, { cause: error });
    const status = Object.hasOwn(COMMON_ERROR_STATUSES, error.code)
      ? COMMON_ERROR_STATUSES[error.code as keyof typeof COMMON_ERROR_STATUSES]
      : 400;
    const code = errorCodeForStatus(status);
    const first = error.cause instanceof ValidationError ? error.cause.issues[0] : undefined;
    return new AppError(code, first?.message ?? (code === 'INVALID_INPUT' ? INVALID_REQUEST_MESSAGE : error.message), {
      ...(first?.path === undefined ? {} : { path: issuePath(first.path) }),
      cause: error,
    });
  }
  if (error instanceof HTTPException)
    return new AppError(errorCodeForStatus(error.status), error.message, { cause: error });
  if (
    error instanceof Error &&
    error.name === 'RedisError' &&
    'code' in error &&
    typeof error.code === 'string' &&
    error.code.startsWith('ERR_REDIS_CONNECTION_')
  ) {
    return new AppError('SERVICE_UNAVAILABLE', SERVICE_UNAVAILABLE_MESSAGE, { cause: error, retryable: true });
  }
  return new AppError('INTERNAL_ERROR', 'Internal server error', { cause: error });
}

export const publicErrorMessage = (error: AppError): string =>
  error.status >= 500 && error.status !== 502 && error.status !== 503 ? 'Internal server error' : error.message;

export function errorProblem(requestId: string, error: unknown): Problem {
  const e = toAppError(error);
  const issueSource = error instanceof AggregateError ? (findAggregateMatch(error)?.source ?? error) : error;
  const issues =
    issueSource instanceof z.ZodError
      ? issueSource.issues
      : issueSource instanceof ORPCError &&
          issueSource.code === 'BAD_REQUEST' &&
          issueSource.cause instanceof ValidationError
        ? issueSource.cause.issues
        : undefined;
  const extra =
    e.extra === undefined
      ? undefined
      : Object.fromEntries(Object.entries(e.extra).filter(([k]) => !PROBLEM_CORE_FIELDS.has(k)));
  return {
    ...extra,
    code: e.code,
    message: publicErrorMessage(e),
    status: e.status,
    requestId,
    retryable: e.retryable,
    ...(e.path === undefined ? {} : { path: e.path }),
    ...(e.resource === undefined ? {} : { resource: e.resource }),
    ...(e.resourceId === undefined ? {} : { resourceId: e.resourceId }),
    hint: e.hint ?? ERROR_META[e.code].hint,
    docUrl: `/api/v1/docs#error-${e.code}`,
    ...(issues === undefined
      ? {}
      : { errors: issues.map((i) => ({ path: issuePath(i.path ?? []), message: i.message })) }),
  };
}
