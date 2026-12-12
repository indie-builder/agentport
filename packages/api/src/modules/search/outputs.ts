import { readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { createConcurrencyLimit, isAppError } from '@agentport/core';
import { repo } from '@agentport/db';
import { hasErrorCode, type PersonalOutputItem, type PersonalOutputList } from '@agentport/shared';

import { requireUser } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { listWorkspaceOutputs } from '../../lib/outputs.js';

const OUTPUT_SCAN_CONCURRENCY = 8;

export async function collectPersonalOutputs(
  c: RequestContext,
  options: { q: string | undefined; limit: number },
): Promise<PersonalOutputList> {
  const convs = await repo.chat.listOwnConversationsWithAgent(c.db, requireUser(c).businessId, 50);
  if (convs.length === 0) return { items: [], truncated: false };
  const rootDir = resolve(c.config.WORKSPACES_DIR);
  const rootExists = await stat(rootDir).then(
    () => true,
    (err: unknown) => (hasErrorCode(err, 'ENOENT') ? false : ('fallback' as const)),
  );
  if (rootExists === false) return { items: [], truncated: false };

  const limitScan = createConcurrencyLimit(OUTPUT_SCAN_CONCURRENCY);
  const slugDirs = new Map<string, Set<string> | 'fallback'>();
  if (rootExists === true) {
    const uniqueSlugs = [...new Set(convs.map((conv) => conv.agentSlug))];
    await Promise.all(
      uniqueSlugs.map((slug) =>
        limitScan(async () => {
          const dir = join(rootDir, slug, 'conversation-outputs');
          try {
            slugDirs.set(slug, new Set(await readdir(dir)));
          } catch (err: unknown) {
            slugDirs.set(slug, hasErrorCode(err, 'ENOENT') ? new Set() : 'fallback');
          }
        }),
      ),
    );
  }

  const candidateConvs =
    rootExists === true
      ? convs.filter((conv) => {
          const present = slugDirs.get(conv.agentSlug);
          return present === 'fallback' || present?.has(conv.id) === true;
        })
      : convs;

  const pages = await Promise.all(
    candidateConvs.map((conv) =>
      limitScan(async () => ({
        conv,
        page: await listWorkspaceOutputs(c, { slug: conv.agentSlug, conversationId: conv.id, limit: 100 }).catch(
          (err: unknown) => {
            if (isAppError(err) && err.code === 'NOT_FOUND') return { items: [], nextCursor: null };
            throw err;
          },
        ),
      })),
    ),
  );
  const needle = options.q ? options.q.toLocaleLowerCase() : null;
  const items: PersonalOutputItem[] = pages.flatMap(({ conv, page }) =>
    page.items
      .filter((f) => needle === null || f.path.toLocaleLowerCase().includes(needle))
      .map(({ runId, path, size, mediaType: mimeType, createdAt }) => ({
        conversationId: conv.id,
        conversationTitle: conv.title || '未命名会话',
        agentId: conv.agentId,
        agentName: conv.agentName,
        runId,
        path,
        size,
        mimeType,
        createdAt,
      })),
  );
  items.sort((a, b) =>
    a.createdAt !== b.createdAt
      ? a.createdAt < b.createdAt
        ? 1
        : -1
      : `${a.conversationId}:${a.runId}:${a.path}`.localeCompare(`${b.conversationId}:${b.runId}:${b.path}`),
  );
  return {
    items: items.slice(0, options.limit),
    truncated: items.length > options.limit || pages.some((p) => p.page.nextCursor !== null),
  };
}
