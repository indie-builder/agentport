import { isAppError, listOutputFiles, readOutputFile } from '@agentport/core';
import { repo } from '@agentport/db';
import type { OutputFile, PersonalOutputItem, PersonalOutputList } from '@agentport/shared';
import { requireUser } from '../http/access.js';
import type { RequestContext } from '../http/context.js';

export const OUTPUT_MISSING_MESSAGE = '成果文件不存在，可能已被清理';
export const SHARE_MISSING_MESSAGE = '分享不存在或已失效';
type WorkspaceContext = { config: { WORKSPACES_DIR: string } };

export const readWorkspaceOutput = (
  c: WorkspaceContext,
  input: { slug: string; conversationId: string; runId: string; path: string },
): Promise<{ file: OutputFile; data: Buffer }> =>
  readOutputFile({ root: c.config.WORKSPACES_DIR, ...input });

export const listWorkspaceOutputs = (
  c: WorkspaceContext,
  input: { slug: string; conversationId: string; limit: number; before?: string; runId?: string },
) => listOutputFiles({ root: c.config.WORKSPACES_DIR, ...input });

export function previewText(
  data: Buffer,
  mediaType: string,
):
  | { ok: true; content: string }
  | { ok: false; code: 'PAYLOAD_TOO_LARGE' | 'UNSUPPORTED_MEDIA_TYPE'; message: string } {
  if (data.length > 1024 * 1024)
    return { ok: false, code: 'PAYLOAD_TOO_LARGE', message: '文件超过 1MiB，请下载原件查看' };
  if (
    !mediaType.startsWith('text/') &&
    mediaType !== 'application/json' &&
    mediaType !== 'image/svg+xml'
  ) {
    return { ok: false, code: 'UNSUPPORTED_MEDIA_TYPE', message: '该文件不能直接预览，请下载原件' };
  }
  try {
    return { ok: true, content: new TextDecoder('utf-8', { fatal: true }).decode(data) };
  } catch {
    return {
      ok: false,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      message: '该文件不是有效的 UTF-8 文本，请下载原件',
    };
  }
}

export const safeMediaType = (mediaType: string): string =>
  /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(mediaType)
    ? mediaType
    : 'application/octet-stream';

export async function collectPersonalOutputs(
  context: RequestContext,
  options: { q: string | undefined; limit: number },
): Promise<PersonalOutputList> {
  const conversations = await repo.chat.listOwnConversationsWithAgent(
    context.db,
    requireUser(context).businessId,
    50,
  );
  const pages = await Promise.all(
    conversations.map(async (conversation) => ({
      conversation,
      page: await listWorkspaceOutputs(context, {
        slug: conversation.agentSlug,
        conversationId: conversation.id,
        limit: 100,
      }).catch((error: unknown) => {
        if (isAppError(error) && error.code === 'NOT_FOUND') return { items: [], nextCursor: null };
        throw error;
      }),
    })),
  );
  const needle = options.q ? options.q.toLocaleLowerCase() : null;
  const items = pages.flatMap(({ conversation, page }) =>
    page.items.flatMap((file): PersonalOutputItem[] =>
      needle !== null && !file.path.toLocaleLowerCase().includes(needle)
        ? []
        : [
            {
              conversationId: conversation.id,
              conversationTitle: conversation.title || '未命名会话',
              agentId: conversation.agentId,
              agentName: conversation.agentName,
              runId: file.runId,
              path: file.path,
              size: file.size,
              mimeType: file.mediaType,
              createdAt: file.createdAt,
            },
          ],
    ),
  );
  items.sort((a, b) =>
    a.createdAt !== b.createdAt
      ? a.createdAt < b.createdAt
        ? 1
        : -1
      : `${a.conversationId}:${a.runId}:${a.path}`.localeCompare(
          `${b.conversationId}:${b.runId}:${b.path}`,
        ),
  );
  return {
    items: items.slice(0, options.limit),
    truncated: items.length > options.limit || pages.some(({ page }) => page.nextCursor !== null),
  };
}
