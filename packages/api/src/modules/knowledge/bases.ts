import { ASR_PROFILE_INVALID_MESSAGE, chunkBlocks, fail, markdownBlocks } from '@agentport/core';
import { type Database, newId, repo, schema } from '@agentport/db';
import * as sp from '@agentport/shared';
import { and, eq, sql } from 'drizzle-orm';
import { isPgCode } from '../../http/errors.js';
import { collectPages, type PageQuery, pageOptions } from '../../http/pagination.js';
import { mapCursorPage } from '../../http/route-helpers.js';
import * as s from './shared.js';

const FOLDER_SLASH_MESSAGE = '文件夹名称不能包含 "/"';
const FOLDER_CONFLICT_MESSAGE = '同级下已有同名文件夹';
const SLUG_CONFLICT_MESSAGE = '该 slug 已被占用，请换一个';
const CHUNK_PREVIEW_MAX = 50;
const rk = repo.knowledge;

async function onUniqueConflict<T>(fn: () => Promise<T>, message: string): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (isPgCode(err, '23505')) fail('CONFLICT', message);
    throw err;
  }
}

function assertImageSettings(
  settings: sp.KnowledgeBaseSettings,
  emb: {
    embeddingProtocol: string;
    model: string;
    imageInputEnabled: boolean;
    enabled: boolean;
  } | null,
) {
  if (!emb) fail('CONFLICT', 'embedding profile 不存在，可能已被删除');
  if (!settings.imageProcessing.enabled || !settings.imageProcessing.imageVectorEnabled) return;
  const ok =
    emb.enabled &&
    sp.supportsKnowledgeImageVectors({
      protocol: emb.embeddingProtocol,
      model: emb.model,
      supportsImageInput: emb.imageInputEnabled,
    });
  if (!ok)
    fail(
      'CONFLICT',
      '图片向量需要当前 embedding profile 为 cohere_v2 + embed-v4.0 且开启图片输入；请先创建并切换到满足条件的 profile',
    );
}

async function resolveValidatedProfiles(
  deps: s.KnowledgeDeps,
  ids: { embeddingId: string; rerankId: string | null; asrId: string | null },
  unchanged?: { embedding: boolean; rerank: boolean; asr: boolean },
) {
  const [emb, rerank, asr] = await Promise.all([
    rk.getModelProfileWithSecret(deps.db, ids.embeddingId),
    ids.rerankId ? rk.getModelProfileWithSecret(deps.db, ids.rerankId) : null,
    ids.asrId ? rk.getModelProfileWithSecret(deps.db, ids.asrId) : null,
  ]);
  if (unchanged?.embedding) {
    if (!emb) fail('INVALID_INPUT', 'embedding profile 不存在，可能已被删除');
  } else if (emb?.kind !== 'embedding' || !emb.enabled)
    fail('INVALID_INPUT', 'embedding profile 不存在、类型不符或已禁用');
  if (!unchanged?.rerank && ids.rerankId && (rerank?.kind !== 'rerank' || !rerank.enabled))
    fail('INVALID_INPUT', 'rerank profile 不存在、类型不符或已禁用');
  if (unchanged?.asr) {
    if (ids.asrId && !asr) fail('INVALID_INPUT', 'ASR profile 不存在，可能已被删除');
  } else if (ids.asrId && (asr?.kind !== 'asr' || !asr.enabled))
    fail('INVALID_INPUT', ASR_PROFILE_INVALID_MESSAGE);
  return emb;
}

export const listPinnedBaseIds = async (d: s.KnowledgeDeps) => ({
  baseIds:
    d.actor === '' || d.actor === 'anonymous' ? [] : await rk.listPinnedBaseIds(d.db, d.actor),
});
export const setBasePin = async (d: s.KnowledgeDeps, r: s.BaseRow, pinned: boolean) => {
  await rk.setBasePin(d.db, d.actor, r.id, pinned);
  return { pinned };
};
export const listBases = async (
  d: s.KnowledgeDeps,
  q: PageQuery,
  access: sp.ResourceAccessFilter,
) => mapCursorPage(await rk.listBases(d.db, pageOptions(q), access), s.toBase);

export async function createBase(
  deps: s.KnowledgeDeps,
  input: s.KIn['bases']['create']['body'] & { status?: sp.KnowledgeBaseStatus | undefined },
) {
  const emb = await resolveValidatedProfiles(deps, {
    embeddingId: input.embeddingProfileId,
    rerankId: input.rerankProfileId,
    asrId: input.asrProfileId,
  });
  if (input.settings.chunkOverlap >= input.settings.chunkTokens)
    fail('INVALID_INPUT', s.CHUNK_OVERLAP_INVALID_MESSAGE);
  assertImageSettings(input.settings, emb);
  return onUniqueConflict(async () => {
    const baseId = newId('knowledgeBase');
    const row = await deps.db.transaction(async (tx) => {
      if (await rk.baseSlugExists(tx, input.slug)) fail('CONFLICT', SLUG_CONFLICT_MESSAGE);
      const srv = {
        kind: 'knowledge' as const,
        resourceId: baseId,
        slug: input.slug,
        ownerBusinessId: deps.businessId,
      };
      const server = await repo.servers.upsertManagedServer(tx, srv);
      return rk.createBase(tx, {
        ...input,
        id: baseId,
        serverId: server.id,
        ownerBusinessId: deps.businessId,
      });
    });
    await s.auditKnowledge(deps, 'knowledge.base.created', row.id, { slug: row.slug });
    return s.toBase(row);
  }, SLUG_CONFLICT_MESSAGE);
}

export async function updateBase(
  deps: s.KnowledgeDeps,
  cur: s.BaseRow,
  body: s.KIn['bases']['update']['body'],
) {
  const spPatch = body.settings;
  const merged = sp.knowledgeBaseSettingsSchema.safeParse({
    ...cur.settings,
    ...spPatch,
    imageProcessing: { ...cur.settings.imageProcessing, ...spPatch?.imageProcessing },
  });
  if (!merged.success) fail('INVALID_INPUT', merged.error.issues[0]?.message ?? '知识库设置不合法');
  const settings = merged.data;
  if (settings.chunkOverlap >= settings.chunkTokens)
    fail('INVALID_INPUT', s.CHUNK_OVERLAP_INVALID_MESSAGE);
  const nextEmb = body.embeddingProfileId ?? cur.embeddingProfileId;
  const nextRerank =
    body.rerankProfileId === undefined ? cur.rerankProfileId : body.rerankProfileId;
  const nextAsr = body.asrProfileId === undefined ? cur.asrProfileId : body.asrProfileId;
  const unchanged = {
    embedding: nextEmb === cur.embeddingProfileId,
    rerank: nextRerank === cur.rerankProfileId,
    asr: nextAsr === cur.asrProfileId,
  };
  const emb = await resolveValidatedProfiles(
    deps,
    { embeddingId: nextEmb, rerankId: nextRerank, asrId: nextAsr },
    unchanged,
  );
  assertImageSettings(settings, emb);
  const { settings: _s, ...rest } = body;
  const keys = [
    'name',
    'description',
    'status',
    'embeddingProfileId',
    'rerankProfileId',
    'asrProfileId',
  ] as const;
  const changed = keys.filter((k) => body[k] !== undefined && body[k] !== cur[k]);
  const fields =
    spPatch !== undefined && !Bun.deepEquals(cur.settings, settings, true)
      ? [...changed, 'settings']
      : changed;
  const row = await rk.updateBase(
    deps.db,
    cur.id,
    s.compactPatch({ ...rest, ...(spPatch === undefined ? {} : { settings }) }),
  );
  if (!row) s.notFound('知识库');
  if (fields.length > 0) await s.auditKnowledge(deps, 'knowledge.base.updated', row.id, { fields });
  return s.toBase(row);
}

export async function deleteBase(deps: s.KnowledgeDeps, row: s.BaseRow): Promise<void> {
  const unbound = await deps.db.transaction(async (tx) => {
    const agents = await tx.execute<{ agent_id: string }>(
      sql`select agent_id from agent_servers where server_id = ${row.serverId}`,
    );
    await repo.servers.deleteManagedServer(tx, {
      kind: 'knowledge',
      resourceId: row.id,
      serverId: row.serverId,
    });
    return agents;
  });
  await s.auditKnowledge(deps, 'knowledge.base.deleted', row.id, {
    unboundAgents: unbound.map((e) => e.agent_id),
  });
}

export async function getBaseSummary(deps: s.KnowledgeDeps, id: string) {
  const sum = (await rk.getBaseSummary(deps.db, id)) ?? s.notFound('知识库');
  return {
    ...sum,
    lastJob:
      sum.lastJob === null
        ? null
        : {
            id: sum.lastJob.id,
            type: sum.lastJob.type,
            status: sum.lastJob.status,
            ...s.isoDates({ createdAt: sum.lastJob.createdAt, updatedAt: sum.lastJob.updatedAt }),
          },
  };
}

export const listBaseActivity = async (deps: s.KnowledgeDeps, base: s.BaseRow, query: PageQuery) =>
  mapCursorPage(await rk.listBaseActivity(deps.db, base.id, pageOptions(query)), (row) => {
    const { detail: _d, ...rest } = row as typeof row & { detail?: unknown };
    return s.isoDates(rest);
  });

export function previewChunks(row: s.BaseRow, body: s.KIn['bases']['chunkPreview']['body']) {
  const chunkTokens = body.chunkTokens ?? row.settings.chunkTokens;
  const chunkOverlap = body.chunkOverlap ?? row.settings.chunkOverlap;
  if (chunkOverlap >= chunkTokens) fail('INVALID_INPUT', s.CHUNK_OVERLAP_INVALID_MESSAGE);
  const blocks = markdownBlocks(body.sample, (line, startOffset = 0, endOffset = startOffset) => ({
    page: 'unknown',
    line,
    startOffset,
    endOffset,
  }));
  const chunks = chunkBlocks(blocks, body.sample, { chunkSize: chunkTokens, chunkOverlap });
  const lengths = chunks.map((c) => c.content.length);
  const total = lengths.reduce((sum, l) => sum + l, 0);
  return {
    chunks: chunks.slice(0, CHUNK_PREVIEW_MAX).map((c, index) => ({
      index,
      heading: c.heading,
      content: c.content,
      length: c.content.length,
    })),
    stats: {
      count: chunks.length,
      avgChars: lengths.length ? Math.round(total / lengths.length) : 0,
      minChars: lengths.length ? Math.min(...lengths) : 0,
      maxChars: lengths.length ? Math.max(...lengths) : 0,
    },
    truncated: chunks.length > CHUNK_PREVIEW_MAX,
  };
}

const slugWithSuffix = (slug: string, suffix: string) =>
  `${slug.slice(0, 64 - suffix.length)}${suffix}`;

async function availableCopySlug(deps: s.KnowledgeDeps, sourceSlug: string): Promise<string> {
  const preferred = slugWithSuffix(sourceSlug, '-copy');
  if (!(await rk.baseSlugExists(deps.db, preferred))) return preferred;
  for (let i = 2; ; i += 1) {
    const candidate = slugWithSuffix(sourceSlug, `-${i}`);
    if (!(await rk.baseSlugExists(deps.db, candidate))) return candidate;
  }
}

export async function duplicateBase(
  deps: s.KnowledgeDeps,
  src: s.BaseRow,
  body: s.KIn['bases']['duplicate']['body'],
) {
  const row = await createBase(deps, {
    slug: body.slug ?? (await availableCopySlug(deps, src.slug)),
    name: body.name ?? `${src.name.slice(0, 117)} 副本`,
    description: body.description ?? src.description,
    embeddingProfileId: src.embeddingProfileId,
    rerankProfileId: src.rerankProfileId,
    asrProfileId: src.asrProfileId,
    status: src.status,
    settings: src.settings,
  });
  await s.auditKnowledge(deps, 'knowledge.base.duplicated', row.id, {
    sourceId: src.id,
    slug: row.slug,
  });
  return row;
}

type FolderItem = NonNullable<Awaited<ReturnType<typeof rk.listFolders>>>['items'][number];
const toFolder = ({ id, baseId, parentId, name, path, createdAt }: FolderItem) =>
  s.isoDates({ id, baseId, parentId, name, path, createdAt });
export const listFolders = async (d: s.KnowledgeDeps, id: string) =>
  (await collectPages((o) => rk.listFolders(d.db, id, o))).map(toFolder);
export const deleteFolder = async (d: s.KnowledgeDeps, id: string) => {
  if (!(await rk.deleteFolder(d.db, id))) s.notFound('文件夹');
};

export async function folderForPath(
  db: Database,
  baseId: string,
  rootFolderId: string | null,
  parts: string[],
): Promise<string | null> {
  let parentId = rootFolderId;
  let parentPath = '';
  if (rootFolderId !== null) {
    const root = await rk.getFolder(db, rootFolderId);
    if (!root || root.baseId !== baseId) throw new Error('root folder missing');
    parentPath = root.path;
  }
  const tf = schema.knowledgeFolders;
  for (const name of parts) {
    const path = `${parentPath}/${name}`;
    const find = () =>
      db
        .select({ id: tf.id })
        .from(tf)
        .where(and(eq(tf.baseId, baseId), eq(tf.path, path)))
        .limit(1);
    const [existing] = await find();
    if (existing) parentId = existing.id;
    else {
      try {
        parentId = (await rk.createFolder(db, { baseId, parentId, name, path })).id;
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

export async function createFolder(
  deps: s.KnowledgeDeps,
  base: s.BaseRow,
  body: s.KIn['bases']['createFolder']['body'],
) {
  const parent = body.parentId ? await rk.getFolder(deps.db, body.parentId) : null;
  if (body.parentId && (!parent || parent.baseId !== base.id))
    fail('INVALID_INPUT', '父文件夹不存在或属于其他知识库');
  if (body.name.includes('/')) fail('INVALID_INPUT', FOLDER_SLASH_MESSAGE);
  const input = {
    baseId: base.id,
    parentId: parent?.id ?? null,
    name: body.name,
    path: parent ? `${parent.path}/${body.name}` : `/${body.name}`,
  };
  return onUniqueConflict(
    async () => toFolder(await rk.createFolder(deps.db, input)),
    FOLDER_CONFLICT_MESSAGE,
  );
}

export async function updateFolder(
  deps: s.KnowledgeDeps,
  folderId: string,
  body: s.KIn['folders']['update']['body'],
) {
  const current = (await rk.getFolder(deps.db, folderId)) ?? s.notFound('文件夹');
  if (body.name?.includes('/')) fail('INVALID_INPUT', FOLDER_SLASH_MESSAGE);
  return onUniqueConflict(
    async () => toFolder((await rk.updateFolder(deps.db, current.id, body)) ?? current),
    FOLDER_CONFLICT_MESSAGE,
  );
}

export const listTags = async (d: s.KnowledgeDeps, id: string) =>
  (await rk.listTags(d.db, id)).map(s.isoDates);
export async function createTag(deps: s.KnowledgeDeps, base: s.BaseRow, name: string) {
  const existing = await rk.findTagByName(deps.db, base.id, name);
  if (existing) return s.isoDates(existing);
  const row = await rk.upsertTag(deps.db, base.id, name);
  await s.auditKnowledge(deps, 'knowledge.tag.created', row.id, { baseId: row.baseId });
  return s.isoDates(row);
}
export async function renameTag(deps: s.KnowledgeDeps, tagId: string, name: string) {
  return onUniqueConflict(async () => {
    const row = (await rk.updateTag(deps.db, tagId, name)) ?? s.notFound('标签');
    await s.auditKnowledge(deps, 'knowledge.tag.renamed', row.id, {
      name: row.name,
      baseId: row.baseId,
    });
    return s.isoDates(row);
  }, '同名标签已存在');
}
export async function deleteTag(d: s.KnowledgeDeps, tagId: string) {
  const tag = await rk.getTag(d.db, tagId);
  if (!tag || !(await rk.deleteTag(d.db, tag.id))) s.notFound('标签');
  await s.auditKnowledge(d, 'knowledge.tag.deleted', tag.id, { baseId: tag.baseId });
}
