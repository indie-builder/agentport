import { AppError } from '@agentport/core';

import { getTrustedOrigins, isTrustedOrigin } from '../config.js';
import type { RequestContext } from './context.js';

function isOriginAllowed(context: RequestContext): boolean {
  const origin = context.request.headers.get('origin');
  if (!origin) return context.request.headers.get('sec-fetch-site')?.trim().toLowerCase() !== 'cross-site';
  if (origin === new URL(context.request.url).origin) return true;
  return isTrustedOrigin(origin, getTrustedOrigins(context.config));
}

export function requireTrustedOrigin(context: RequestContext): void {
  if (!isOriginAllowed(context)) throw new AppError('FORBIDDEN', 'origin not allowed');
}
