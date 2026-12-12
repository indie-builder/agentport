import type { RouteAccess } from '@agentport/contract/access';
import type { MiddlewareHandler } from 'hono';

import { assertNever } from '../lib/assert-never.js';
import { requirePermission, requireUser } from './access.js';
import type { HttpEnv, RequestContext } from './context.js';
import { requireTrustedOrigin } from './origin.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export async function enforceAccess(context: RequestContext, access: RouteAccess): Promise<void> {
  switch (access.kind) {
    case 'public':
    case 'service':
      return;
    case 'authenticated':
      await context.authenticate(context);
      requireUser(context);
      break;
    case 'permission':
      await context.authenticate(context);
      await requirePermission(context, access.permissionId);
      break;
    default:
      return assertNever(access);
  }
  if (!SAFE_METHODS.has(context.request.method)) requireTrustedOrigin(context);
}

export const access =
  (routeAccess: RouteAccess, routeLimit?: { max: number; bucket: string }): MiddlewareHandler<HttpEnv> =>
  async (context, next) => {
    const req = context.get('context');
    try {
      await enforceAccess(req, routeAccess);
    } catch (error) {
      await req.limitGlobal();
      throw error;
    }
    if (routeAccess.kind !== 'service') await req.limitGlobal(routeLimit);
    else if (routeLimit !== undefined) await req.limit(routeLimit.max, routeLimit.bucket);
    await next();
  };
