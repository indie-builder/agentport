import { AsyncLocalStorage } from 'node:async_hooks';

import { getOpenAPIMeta, getRouteMeta } from '@agentport/contract/access';
import { AppError, notFound, type NotFoundResource } from '@agentport/core';
import { logEvent } from '@agentport/core/logger';
import { ERROR_META, type ErrorCode, type Problem } from '@agentport/shared';
import type { RouterContract } from '@orpc/contract';
import { OpenAPIHandler } from '@orpc/openapi/fetch';
import {
  type AnyRouter,
  COMMON_ERROR_STATUSES,
  implement,
  type ImplementedProcedure,
  type Implementer,
  type InferSchemaInput,
  type InferSchemaOutput,
  type MergedContext,
  ORPCError,
  type ORPCErrorConstructorMap,
  type ProcedureHandler,
  type ProcedureImplementer,
  walkProcedureContractsSync,
} from '@orpc/server';

import type { RequestContext } from './context.js';
import { errorProblem, toAppError } from './errors.js';
import { enforceAccess } from './middleware.js';

export const ORPC_ERROR_STATUSES: Record<string, number> = {
  ...COMMON_ERROR_STATUSES,
  ...Object.fromEntries(Object.entries(ERROR_META).map(([code, meta]) => [code, meta.status])),
};

const requests = new AsyncLocalStorage<RequestContext>();
type AnyHandler = (...args: never[]) => unknown;
const wrappedHandlers = new WeakSet<AnyHandler>();

class ProblemORPCError extends ORPCError<ErrorCode, Problem> {
  readonly problem: Problem;

  constructor(problem: Problem, cause: unknown) {
    super(problem.code, { message: problem.message, data: problem, cause });
    this.problem = problem;
  }
}

type AllowDates<T> = T extends unknown
  ? string extends T
    ? T | Date
    : T extends
          | Date
          | Uint8Array
          | Blob
          | File
          | Response
          | ReadableStream
          | AsyncIterable<unknown>
          | ((...args: never[]) => unknown)
      ? T
      : T extends (infer U)[]
        ? AllowDates<U>[]
        : T extends readonly (infer U)[]
          ? readonly AllowDates<U>[]
          : T extends object
            ? { [K in keyof T]: AllowDates<T[K]> }
            : T
  : never;

type DateAwareImplementer<T> =
  T extends ProcedureImplementer<infer TInit, infer TCur, infer TIn, infer TOut, infer TErr>
    ? Omit<ProcedureImplementer<TInit, TCur, TIn, TOut, TErr>, 'handler'> & {
        handler(
          handler: ProcedureHandler<
            MergedContext<TInit, TCur>,
            InferSchemaOutput<TIn>,
            AllowDates<InferSchemaInput<TOut>>,
            ORPCErrorConstructorMap<TErr>
          >,
        ): ImplementedProcedure<TInit, TCur, TIn, TOut, TErr>;
      }
    : T extends object
      ? {
          [K in keyof T]: K extends 'router' | 'lazy' | 'use' | 'middleware' | '$context' | '$config'
            ? T[K]
            : DateAwareImplementer<T[K]>;
        }
      : T;

function serializeDates(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    let out: unknown[] | undefined;
    for (let i = 0; i < value.length; i += 1) {
      const item: unknown = value[i];
      const next = item !== null && typeof item === 'object' ? serializeDates(item) : item;
      if (next !== item) {
        out ??= value.slice();
        out[i] = next;
      }
    }
    return out ?? value;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const rec = value as Record<string, unknown>;
  let out: Record<string, unknown> | undefined;
  for (const k in rec) {
    if (!Object.prototype.hasOwnProperty.call(rec, k)) continue;
    const v = rec[k];
    const next = v !== null && typeof v === 'object' ? serializeDates(v) : v;
    if (next !== v) {
      if (out === undefined) {
        out = proto === null ? (Object.create(null) as Record<string, unknown>) : {};
        for (const prev in rec) {
          if (prev === k) break;
          if (Object.prototype.hasOwnProperty.call(rec, prev)) out[prev] = rec[prev];
        }
      }
      out[k] = next;
    } else if (out !== undefined) {
      out[k] = v;
    }
  }
  return out ?? value;
}

function wrapDateHandler<T extends AnyHandler>(fn: T): T {
  if (wrappedHandlers.has(fn)) return fn;
  const wrapped = (async (...args: Parameters<T>) => serializeDates(await fn(...args))) as T;
  wrappedHandlers.add(wrapped);
  return wrapped;
}

function wrapImplementer(impl: object): object {
  return new Proxy(impl, {
    get(target, key) {
      const val: unknown = Reflect.get(target, key);
      if (key === 'handler' && typeof val === 'function') {
        return (fn: AnyHandler) => (val as (h: AnyHandler) => unknown).call(target, wrapDateHandler(fn));
      }
      if (typeof val === 'function') {
        return (...args: unknown[]) => {
          const res = (val as (...a: unknown[]) => unknown).apply(target, args);
          return (key === 'use' || key === '$context' || key === '$config') && res && typeof res === 'object'
            ? wrapImplementer(res)
            : res;
        };
      }
      return val && typeof val === 'object' ? wrapImplementer(val) : val;
    },
  });
}

export function routerFor<C extends RouterContract>(contract: C): DateAwareImplementer<Implementer<C, RequestContext>> {
  return wrapImplementer(
    implement(contract, { disableErrorValidation: true }).$context<RequestContext>(),
  ) as DateAwareImplementer<Implementer<C, RequestContext>>;
}

export function requireFound<T>(row: T | null | undefined, resource: NotFoundResource): T {
  return row ?? notFound(resource);
}

export function createOpenAPIHandler(router: AnyRouter) {
  walkProcedureContractsSync(router, (contract, path) => {
    if (getRouteMeta(contract)?.access === undefined)
      throw new Error(`contract procedure ${path.join('.')} is missing access metadata`);
  });
  return new OpenAPIHandler<RequestContext>(router, {
    routingInterceptors: [(opts) => requests.run(opts.context, () => opts.next())],
    clientInterceptors: [
      async (opts) => {
        const { context, procedure } = opts;
        const def = procedure['~orpc'];
        const meta = getRouteMeta(procedure);
        const access = meta?.access;
        if (access === undefined) throw new Error('contract procedure is missing access metadata');
        if (!wrappedHandlers.has(def.handler)) def.handler = wrapDateHandler(def.handler);
        context.route = getOpenAPIMeta(procedure)?.path ?? 'orpc';
        try {
          const routeLimit = meta?.rateLimit !== undefined ? { max: meta.rateLimit, bucket: context.route } : undefined;
          if (access.kind === 'public') {
            await context.limitGlobal(routeLimit);
            await enforceAccess(context, access);
          } else {
            try {
              await enforceAccess(context, access);
            } catch (error) {
              await context.limitGlobal();
              throw error;
            }
            if (access.kind !== 'service') await context.limitGlobal(routeLimit);
            else if (routeLimit !== undefined) await context.limit(routeLimit.max, routeLimit.bucket);
          }
          return await opts.next();
        } catch (error) {
          if (error instanceof ORPCError) throw error;
          const body = errorProblem(context.requestId, error);
          if (body.status >= 500)
            logEvent(context.log, 'unhandled error', { code: body.code }, 'error', { err: error });
          else if (body.status !== 401) context.log.warn({ err: error, code: body.code }, 'request rejected');
          throw new ProblemORPCError(body, error);
        }
      },
    ],
    errorStatuses: ORPC_ERROR_STATUSES,
    errorResponseContentType: 'application/problem+json; charset=utf-8',
    errorResponseBodyEncoder: (error) => {
      if (error instanceof ProblemORPCError) return error.problem;
      const context = requests.getStore();
      if (context === undefined) throw new AppError('INTERNAL_ERROR', 'missing request context');
      if (toAppError(error).status >= 500) context.log.error({ err: error }, 'unhandled transport error');
      return errorProblem(context.requestId, error);
    },
  });
}
