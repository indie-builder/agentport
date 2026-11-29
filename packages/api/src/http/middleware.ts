import type { RouteAccess } from '@agentport/contract/access';
import { AppError } from '@agentport/core';
import type { MiddlewareHandler } from 'hono';
import { getTrustedOrigins, isTrustedOrigin } from '../config.js';
import { requirePermission, requireUser } from './access.js';
import type { HttpEnv, RequestContext } from './context.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function requireTrustedOrigin(context: RequestContext): void {
  const origin = context.request.headers.get('origin');
  if (
    origin &&
    origin !== new URL(context.request.url).origin &&
    !isTrustedOrigin(origin, getTrustedOrigins(context.config))
  ) {
    throw new AppError('FORBIDDEN', 'origin not allowed');
  }
}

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
    default: {
      const neverAccess: never = access;
      throw new Error(`Unexpected access kind: ${String(neverAccess)}`);
    }
  }
  if (!SAFE_METHODS.has(context.request.method)) requireTrustedOrigin(context);
}

export const access =
  (routeAccess: RouteAccess): MiddlewareHandler<HttpEnv> =>
  async (context, next) => {
    await enforceAccess(context.get('context'), routeAccess);
    await next();
  };
