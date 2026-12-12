import { AsyncLocalStorage } from 'node:async_hooks';

import type { RouteMeta } from '@agentport/contract/access';
import { AppError, notFound, type NotFoundResource } from '@agentport/core';
import { logEvent } from '@agentport/core/logger';
import { problemSchema } from '@agentport/shared';
import { type AnyContractRouter, ORPCError } from '@orpc/contract';
import { OpenAPIHandler } from '@orpc/openapi/fetch';
import {
  type AnyRouter,
  implement,
  type ImplementedProcedure,
  type Implementer,
  type InferSchemaInput,
  type InferSchemaOutput,
  type ProcedureHandler,
  type ProcedureImplementer,
  traverseContractProcedures,
} from '@orpc/server';

import type { RequestContext } from './context.js';
import { errorProblem, toAppError } from './errors.js';
import { enforceAccess } from './middleware.js';

const requests = new AsyncLocalStorage<RequestContext>();
type AnyHandler = (...args: never[]) => unknown;
const wrappedHandlers = new WeakSet<AnyHandler>();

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
  T extends ProcedureImplementer<infer TInit, infer TCur, infer TIn, infer TOut, infer TErr, infer TMeta>
    ? Omit<ProcedureImplementer<TInit, TCur, TIn, TOut, TErr, TMeta>, 'handler'> & {
        handler(
          handler: ProcedureHandler<TCur, InferSchemaOutput<TIn>, AllowDates<InferSchemaInput<TOut>>, TErr, TMeta>,
        ): ImplementedProcedure<TInit, TCur, TIn, TOut, TErr, TMeta>;
      }
    : T extends object
      ? {
          [K in keyof T]: K extends 'router' | 'lazy' | 'use' | 'middleware' | '$context' | '$config'
            ? T[K]
            : DateAwareImplementer<T[K]>;
        }
      : T;

function serializeDates(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const next = serializeDates(item);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : value;
  }
  if (value !== null && typeof value === 'object') {
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const next = serializeDates(v);
      if (next !== v) changed = true;
      out[k] = next;
    }
    return changed ? out : value;
  }
  return value;
}

function wrapDateHandler(fn: AnyHandler): AnyHandler {
  if (wrappedHandlers.has(fn)) return fn;
  const wrapped: AnyHandler = async (...args) => serializeDates(await fn(...args));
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

export function routerFor<C extends AnyContractRouter>(
  contract: C,
): DateAwareImplementer<Implementer<C, RequestContext, RequestContext>> {
  return wrapImplementer(implement(contract).$context<RequestContext>()) as DateAwareImplementer<
    Implementer<C, RequestContext, RequestContext>
  >;
}

export function requireFound<T>(row: T | null | undefined, resource: NotFoundResource): T {
  return row ?? notFound(resource);
}

export function createOpenAPIHandler(router: AnyRouter) {
  traverseContractProcedures({ router, path: [] }, ({ contract, path }) => {
    if (contract['~orpc'].meta.access === undefined)
      throw new Error(`contract procedure ${path.join('.')} is missing access metadata`);
  });
  return new OpenAPIHandler<RequestContext>(router, {
    rootInterceptors: [(opts) => requests.run(opts.context, () => opts.next())],
    clientInterceptors: [
      async (opts) => {
        const { context, procedure } = opts;
        const def = procedure['~orpc'] as {
          meta: Partial<RouteMeta>;
          route: { path?: string };
          handler?: (...args: never[]) => unknown;
        };
        const access = def.meta.access;
        if (access === undefined) throw new Error('contract procedure is missing access metadata');
        if (def.handler && !wrappedHandlers.has(def.handler)) def.handler = wrapDateHandler(def.handler);
        context.route = def.route.path ?? 'orpc';
        try {
          if (access.kind === 'public') {
            await context.limitGlobal();
            if (def.meta.rateLimit !== undefined) await context.limit(def.meta.rateLimit, context.route);
            await enforceAccess(context, access);
          } else {
            try {
              await enforceAccess(context, access);
            } catch (error) {
              await context.limitGlobal();
              throw error;
            }
            if (access.kind !== 'service') await context.limitGlobal();
            if (def.meta.rateLimit !== undefined) await context.limit(def.meta.rateLimit, context.route);
          }
          return await opts.next();
        } catch (error) {
          if (error instanceof ORPCError) throw error;
          const body = errorProblem(context.requestId, error);
          if (body.status >= 500)
            logEvent(context.log, 'unhandled error', { code: body.code }, 'error', { err: error });
          else if (body.status !== 401) context.log.warn({ err: error, code: body.code }, 'request rejected');
          throw new ORPCError(body.code, { status: body.status, message: body.message, data: body, cause: error });
        }
      },
    ],
    customErrorResponseBodyEncoder: (error) => {
      if (problemSchema.safeParse(error.data).success) return error.data;
      const context = requests.getStore();
      if (context === undefined) throw new AppError('INTERNAL_ERROR', 'missing request context');
      if (toAppError(error).status >= 500) context.log.error({ err: error }, 'unhandled transport error');
      return errorProblem(context.requestId, error);
    },
  });
}
