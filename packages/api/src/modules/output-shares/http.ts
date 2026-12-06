import { fail } from '@agentport/core';
import type { Hono } from 'hono';

import { attachmentResponse } from '../../http/attachment.js';
import { type HttpEnv, requestContext } from '../../http/context.js';
import { access } from '../../http/middleware.js';
import { safeMediaType, SHARE_MISSING_MESSAGE } from '../../lib/outputs.js';
import { resolveSharedFile } from './shared.js';

export function registerOutputSharesHttp(app: Hono<HttpEnv>): void {
  app.get(
    '/api/public/output-shares/:id/download',
    access({
      kind: 'service',
      boundary: 'share-token',
      reason: 'public share authenticates with the link token, not a session',
    }),
    async (c) => {
      const ctx = requestContext(c);
      await ctx.limitGlobal();
      const shared = await resolveSharedFile(ctx, c.req.param('id'));
      if (!shared) fail('NOT_FOUND', SHARE_MISSING_MESSAGE);
      return attachmentResponse(new Uint8Array(shared.data), shared.file.path, safeMediaType(shared.file.mediaType));
    },
  );
}
