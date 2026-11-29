import { AsyncLocalStorage } from 'node:async_hooks';
import type { RouteMeta } from '@agentport/contract/access';
import { AppError } from '@agentport/core';
import { logEvent } from '@agentport/core/logger';
import { problemSchema } from '@agentport/shared';
import { ORPCError } from '@orpc/contract';
import { OpenAPIHandler } from '@orpc/openapi/fetch';
import { type AnyRouter, traverseContractProcedures } from '@orpc/server';
import type { RequestContext } from './context.js';
import { errorProblem, toAppError } from './errors.js';
import { enforceAccess } from './middleware.js';

const requests = new AsyncLocalStorage<RequestContext>();

export function createOpenAPIHandler(router: AnyRouter) {
  traverseContractProcedures({ router, path: [] }, ({ contract, path }) => {
    if (contract['~orpc'].meta.access === undefined) {
      throw new Error(`contract procedure ${path.join('.')} is missing access metadata`);
    }
  });
  return new OpenAPIHandler<RequestContext>(router, {
    rootInterceptors: [({ context, next }) => requests.run(context, next)],
    clientInterceptors: [
      async ({ context, procedure, next }) => {
        const meta: Partial<RouteMeta> = procedure['~orpc'].meta;
        if (meta.access === undefined)
          throw new Error('contract procedure is missing access metadata');
        context.route = procedure['~orpc'].route.path ?? 'orpc';
        try {
          if (meta.rateLimit !== undefined)
            await context.limit(meta.rateLimit, context.route ?? 'orpc');
          await enforceAccess(context, meta.access);
          return await next();
        } catch (error) {
          if (error instanceof ORPCError) throw error;
          const body = errorProblem(context.requestId, error);
          if (body.status >= 500)
            logEvent(context.log, 'unhandled error', { code: body.code }, 'error', { err: error });
          else if (body.status !== 401)
            context.log.warn({ err: error, code: body.code }, 'request rejected');
          throw new ORPCError(body.code, {
            status: body.status,
            message: body.message,
            data: body,
            cause: error,
          });
        }
      },
    ],
    customErrorResponseBodyEncoder: (error) => {
      if (problemSchema.safeParse(error.data).success) return error.data;
      const context = requests.getStore();
      if (context === undefined) throw new AppError('INTERNAL_ERROR', 'missing request context');
      if (toAppError(error).status >= 500)
        context.log.error({ err: error }, 'unhandled transport error');
      return errorProblem(context.requestId, error);
    },
  });
}
