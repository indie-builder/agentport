import { AppError } from '@agentport/core';
import { type Database, repo, schema } from '@agentport/db';
import { and, eq } from 'drizzle-orm';
import { isPgCode } from '../../../http/errors.js';
import { collectPages } from '../../../http/pagination.js';
import { serializeDates } from '../../../http/route-helpers.js';
import { type BaseRow, type KnowledgeDeps, notFound } from './shared.js';

type FolderRow = NonNullable<
  Awaited<ReturnType<typeof repo.knowledge.listFolders>>
>['items'][number];
type TagRow = Awaited<ReturnType<typeof repo.knowledge.listTags>>[number];

const FOLDER_SLASH_MESSAGE = '文件夹名称不能包含 "/"';
const FOLDER_CONFLICT_MESSAGE = '同级下已有同名文件夹';

const toFolder = ({ id, baseId, parentId, name, path, createdAt }: FolderRow) =>
  serializeDates({ id, baseId, parentId, name, path, createdAt });
const toTag = (row: TagRow) => serializeDates(row);

export async function folderForPath(
  db: Database,
  baseId: string,
  rootFolderId: string | null,
  parts: string[],
): Promise<string | null> {
  let parentId = rootFolderId;
  let parentPath = '';
  if (rootFolderId !== null) {
    const root = await repo.knowledge.getFolder(db, rootFolderId);
    if (!root || root.baseId !== baseId) throw new Error('root folder missing');
    parentPath = root.path;
  }
  for (const name of parts) {
    const path = `${parentPath}/${name}`;
    const find = () =>
      db
        .select({ id: schema.knowledgeFolders.id })
        .from(schema.knowledgeFolders)
        .where(
          and(eq(schema.knowledgeFolders.baseId, baseId), eq(schema.knowledgeFolders.path, path)),
        )
        .limit(1);
    const [existing] = await find();
    if (existing) {
      parentId = existing.id;
    } else {
      try {
        parentId = (await repo.knowledge.createFolder(db, { baseId, parentId, name, path })).id;
      } catch (err) {
        if (!isPgCode(err, '23505')) throw err;
        const [row] = await find();
        if (!row) throw err;
        parentId = row.id;
      }
    }
    parentPath = path;
  }
  return parentId;
}

export async function listFolders(deps: KnowledgeDeps, base: BaseRow) {
  const folders = await collectPages((options) =>
    repo.knowledge.listFolders(deps.db, base.id, options),
  );
  return folders.map(toFolder);
}

export async function createFolder(
  deps: KnowledgeDeps,
  base: BaseRow,
  body: { parentId: string | null; name: string },
) {
  const parent = body.parentId ? await repo.knowledge.getFolder(deps.db, body.parentId) : null;
  if (body.parentId && (!parent || parent.baseId !== base.id)) {
    throw new AppError('INVALID_INPUT', '父文件夹不存在或属于其他知识库');
  }
  if (body.name.includes('/')) throw new AppError('INVALID_INPUT', FOLDER_SLASH_MESSAGE);
  try {
    return toFolder(
      await repo.knowledge.createFolder(deps.db, {
        baseId: base.id,
        parentId: parent?.id ?? null,
        name: body.name,
        path: parent ? `${parent.path}/${body.name}` : `/${body.name}`,
      }),
    );
  } catch (err) {
    if (isPgCode(err, '23505')) throw new AppError('CONFLICT', FOLDER_CONFLICT_MESSAGE);
    throw err;
  }
}

export async function updateFolder(
  deps: KnowledgeDeps,
  folderId: string,
  body: { name?: string | undefined; parentId?: string | null | undefined },
) {
  const current = await repo.knowledge.getFolder(deps.db, folderId);
  if (!current) notFound('文件夹');
  if (body.name?.includes('/')) throw new AppError('INVALID_INPUT', FOLDER_SLASH_MESSAGE);
  try {
    return toFolder((await repo.knowledge.updateFolder(deps.db, current.id, body)) ?? current);
  } catch (err) {
    if (isPgCode(err, '23505')) throw new AppError('CONFLICT', FOLDER_CONFLICT_MESSAGE);
    throw err;
  }
}

export async function deleteFolder(deps: KnowledgeDeps, folderId: string): Promise<void> {
  if (!(await repo.knowledge.deleteFolder(deps.db, folderId))) notFound('文件夹');
}

export async function listTags(deps: KnowledgeDeps, id: string) {
  return (await repo.knowledge.listTags(deps.db, id)).map(toTag);
}

export async function createTag(deps: KnowledgeDeps, base: BaseRow, name: string) {
  const existing = await repo.knowledge.findTagByName(deps.db, base.id, name);
  if (existing) return toTag(existing);
  const row = await repo.knowledge.upsertTag(deps.db, base.id, name);
  await repo.audit.writeAudit(deps.db, deps.log, {
    actor: deps.actor,
    action: 'knowledge.tag.created',
    target: row.id,
    input: { baseId: row.baseId },
    status: 'ok',
    requestId: deps.requestId,
  });
  return toTag(row);
}

export async function renameTag(deps: KnowledgeDeps, tagId: string, name: string) {
  try {
    const row = await repo.knowledge.updateTag(deps.db, tagId, name);
    if (!row) notFound('标签');
    await repo.audit.writeAudit(deps.db, deps.log, {
      actor: deps.actor,
      action: 'knowledge.tag.renamed',
      target: row.id,
      input: { name: row.name, baseId: row.baseId },
      status: 'ok',
      requestId: deps.requestId,
    });
    return toTag(row);
  } catch (err) {
    if (isPgCode(err, '23505')) throw new AppError('CONFLICT', '同名标签已存在');
    throw err;
  }
}

export async function deleteTag(deps: KnowledgeDeps, tag: TagRow): Promise<void> {
  if (!(await repo.knowledge.deleteTag(deps.db, tag.id))) notFound('标签');
  await repo.audit.writeAudit(deps.db, deps.log, {
    actor: deps.actor,
    action: 'knowledge.tag.deleted',
    target: tag.id,
    input: { baseId: tag.baseId },
    status: 'ok',
    requestId: deps.requestId,
  });
}
