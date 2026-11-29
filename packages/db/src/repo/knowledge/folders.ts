import { AppError } from '@agentport/core';
import { eq, sql } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../../client.js';
import { newId } from '../../id.js';
import { knowledgeFolders } from '../../schema.js';
import { deleteById, firstOrThrow, getById, insertOne } from '../crud.js';
import { prefixPattern } from '../like.js';
import { keysetQueryPage } from '../pagination.js';
import { type KnowledgeFolderRow, type Page, type PageOptions, pageLimit } from './shared.js';

export async function createFolder(
  db: Database,
  input: { baseId: string; parentId: string | null; name: string; path: string },
): Promise<KnowledgeFolderRow> {
  return insertOne(
    await db
      .insert(knowledgeFolders)
      .values({ id: newId('knowledgeFolder'), ...input })
      .returning(),
    'knowledge folder',
  );
}

export function listFolders(
  db: Database,
  baseId: string,
  options: PageOptions = {},
): Promise<Page<KnowledgeFolderRow> | null> {
  return keysetQueryPage(db, {
    table: knowledgeFolders,
    cursor: options.cursor,
    limit: pageLimit(options),
    column: knowledgeFolders.id,
    direction: 'asc',
    where: [eq(knowledgeFolders.baseId, baseId)],
  });
}

export function getFolder(db: DbHandle, id: string): Promise<KnowledgeFolderRow | null> {
  return getById(db, knowledgeFolders, id);
}

async function rewriteFolderPath(
  tx: Transaction,
  folder: KnowledgeFolderRow,
  nextParentId: string | null,
  nextName: string,
): Promise<KnowledgeFolderRow> {
  let nextPath = `/${nextName}`;
  if (nextParentId) {
    const parent = await getFolder(tx, nextParentId);
    if (!parent) throw new AppError('NOT_FOUND', '父文件夹不存在');
    if (parent.baseId !== folder.baseId) {
      throw new AppError('INVALID_INPUT', '父文件夹属于其他知识库');
    }
    if (parent.path === folder.path || parent.path.startsWith(`${folder.path}/`)) {
      throw new AppError('INVALID_INPUT', '不能移动到自身或子孙文件夹下');
    }
    nextPath = `${parent.path}/${nextName}`;
  }
  const row = firstOrThrow(
    await tx
      .update(knowledgeFolders)
      .set({ parentId: nextParentId, name: nextName, path: nextPath })
      .where(eq(knowledgeFolders.id, folder.id))
      .returning(),
    'knowledge folder update',
  );
  // JS length 按 UTF-16 计数，emoji 会多算一位；字符偏移交给 PG char_length。
  await tx.execute(sql`
    update ${knowledgeFolders}
    set path = ${nextPath} || substr(path, char_length(${folder.path}::text) + 1)
    where base_id = ${folder.baseId} and path like ${prefixPattern(`${folder.path}/`)}
  `);
  return row;
}

export async function updateFolder(
  db: Database,
  id: string,
  patch: { parentId?: string | null | undefined; name?: string | undefined },
): Promise<KnowledgeFolderRow | null> {
  return db.transaction(async (tx) => {
    const folder = await getFolder(tx, id);
    if (!folder) return null;
    return rewriteFolderPath(
      tx,
      folder,
      patch.parentId === undefined ? folder.parentId : patch.parentId,
      patch.name ?? folder.name,
    );
  });
}

export function deleteFolder(db: Database, id: string): Promise<boolean> {
  return deleteById(db, knowledgeFolders, id);
}
