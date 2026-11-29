import { AppError, inspectKnowledgeAudio } from '@agentport/core';
import { repo, schema } from '@agentport/db';
import {
  DOCUMENT_JOB_IN_PROGRESS_MESSAGE,
  KNOWLEDGE_DOCUMENT_MAX_BYTES,
  knowledgeIngestInputSnapshotSchema,
} from '@agentport/shared';
import { eq } from 'drizzle-orm';
import { createJob, enqueueKnowledgeJobAfterCommit, storeBlob } from '../service.js';
import { folderForPath } from './folders-tags.js';
import {
  assertBodyBytes,
  assertFolderInBase,
  enqueue,
  fileTitle,
  type KnowledgeDeps,
  notFound,
} from './shared.js';

export const KNOWLEDGE_UPLOAD_BODY_LIMIT = 48 * 1024 * 1024;

function decodeBase64(value: string): Buffer | null {
  const data = Buffer.from(value, 'base64');
  if (data.length === 0) return null;
  return data.toString('base64').replace(/=+$/, '') === value.replace(/=+$/, '') ? data : null;
}

function relativePathParts(raw: string): string[] | null {
  if (raw.includes('\\') || raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return null;
  if ([...raw].some((ch) => (ch.codePointAt(0) ?? 0) < 0x20)) return null;
  const parts = raw.split('/');
  return parts.some((p) => p === '' || p === '.' || p === '..') ? null : parts;
}

export async function uploadDocument(
  deps: KnowledgeDeps,
  id: string,
  body: {
    filename: string;
    mimeType: string;
    dataBase64: string;
    title?: string | undefined;
    folderId: string | null;
    relativePath?: string | undefined;
  },
) {
  const base = await repo.knowledge.getBase(deps.db, id);
  if (!base) notFound('知识库');
  assertBodyBytes(body.dataBase64, KNOWLEDGE_UPLOAD_BODY_LIMIT);
  const data = decodeBase64(body.dataBase64);
  if (!data) throw new AppError('INVALID_INPUT', 'dataBase64 不是合法的 base64');
  if (data.length > KNOWLEDGE_DOCUMENT_MAX_BYTES) {
    throw new AppError('PAYLOAD_TOO_LARGE', '文件解码后超过 32MiB 上限');
  }
  const audio = await inspectKnowledgeAudio({
    data,
    filename: body.filename,
    mimeType: body.mimeType,
  });
  if (audio) {
    if (base.status !== 'active') throw new AppError('CONFLICT', '知识库未启用，不能上传音频');
    if (!base.asrProfileId)
      throw new AppError('CONFLICT', '知识库未绑定音频转录模型，不能上传音频');
    const asr = await repo.knowledge.getModelProfileWithSecret(deps.db, base.asrProfileId);
    if (asr?.kind !== 'asr' || !asr.enabled) {
      throw new AppError('CONFLICT', '知识库绑定的音频转录模型不存在或已禁用');
    }
  }
  if (body.folderId) await assertFolderInBase(deps, base.id, body.folderId);

  let folderId = body.folderId;
  let title = body.title ?? fileTitle(body.filename);
  if (body.relativePath !== undefined) {
    const parts = relativePathParts(body.relativePath);
    if (!parts) {
      throw new AppError(
        'INVALID_INPUT',
        'relativePath 必须是安全的相对路径（不能是绝对路径、.. 或空段）',
      );
    }
    folderId =
      parts.length > 1
        ? await folderForPath(deps.db, base.id, body.folderId, parts.slice(0, -1))
        : body.folderId;
    const filename = parts.at(-1);
    if (filename === undefined) throw new AppError('INVALID_INPUT', 'relativePath 缺少文件名');
    title = body.title ?? fileTitle(filename);
  }
  await repo.governance.assertKnowledgeDocumentQuota(deps.db, base.id);
  const sha = await storeBlob(deps.config.KNOWLEDGE_DIR, data);
  const document = await repo.knowledge.createDocument(deps.db, {
    baseId: base.id,
    folderId,
    title,
    sourceType: 'upload',
    sourceId: null,
    sourceUrl: null,
    sourcePath: null,
    mimeType: audio?.mimeType ?? body.mimeType,
    sizeBytes: data.length,
    metadata: {
      originalFilename: body.filename,
      ...(body.relativePath === undefined ? {} : { relativePath: body.relativePath }),
    },
  });
  await repo.knowledge.updateDocument(deps.db, document.id, { contentHash: sha });
  const job = await enqueue(
    deps,
    { type: 'ingest', documentId: document.id, publish: 'automatic' },
    { baseId: base.id, documentId: document.id },
  );
  await repo.governance.notifyKnowledgeDocumentQuota(deps.db, base.id);
  await repo.audit.writeAudit(deps.db, deps.log, {
    actor: deps.actor,
    action: 'knowledge.document.uploaded',
    target: document.id,
    input: { filename: body.filename, sizeBytes: data.length },
    status: 'ok',
    requestId: deps.requestId,
  });
  return { documentId: document.id, jobId: job.id };
}

export async function reprocessDocument(
  deps: KnowledgeDeps,
  documentId: string,
  body: { confirmOverwriteManualChunks: boolean },
) {
  const job = await deps.db.transaction(async (tx) => {
    const [initial] = await tx
      .select({ baseId: schema.knowledgeDocuments.baseId })
      .from(schema.knowledgeDocuments)
      .where(eq(schema.knowledgeDocuments.id, documentId))
      .limit(1);
    if (!initial) notFound('文档');
    const [base] = await tx
      .select({ id: schema.knowledgeBases.id })
      .from(schema.knowledgeBases)
      .where(eq(schema.knowledgeBases.id, initial.baseId))
      .limit(1)
      .for('key share');
    if (!base) notFound('文档');
    const [row] = await tx
      .select()
      .from(schema.knowledgeDocuments)
      .where(eq(schema.knowledgeDocuments.id, documentId))
      .limit(1)
      .for('update');
    if (!row) notFound('文档');
    if (row.status === 'disabled' || row.disabledReason !== null) {
      throw new AppError('CONFLICT', '文档已停用，不能通过重解析恢复；请先完成来源同步或显式启用');
    }
    if (await repo.knowledge.hasUnpublishedDraft(tx, row)) {
      throw new AppError('CONFLICT', '文档存在未发布的草稿，请先发布或放弃草稿后再重解析');
    }
    if ((await repo.knowledge.findActiveReprocessJobId(tx, row.id)) !== null) {
      throw new AppError('CONFLICT', DOCUMENT_JOB_IN_PROGRESS_MESSAGE);
    }
    if (row.currentVersionId) {
      const manualChunkCount = await repo.knowledge.countEditedChunks(tx, row.currentVersionId);
      if (manualChunkCount > 0 && !body.confirmOverwriteManualChunks) {
        throw new AppError(
          'CONFLICT',
          `存在 ${manualChunkCount} 个人工编辑的分块，重解析会丢弃这些修改；请确认后重试`,
        );
      }
    }
    const firstManual =
      row.sourceType === 'manual' &&
      row.contentKind === 'document' &&
      row.currentVersionId === null;
    if (firstManual && row.status !== 'failed')
      throw new AppError('CONFLICT', '文档正在首次入库，请稍后重试');
    if (firstManual) {
      const input = knowledgeIngestInputSnapshotSchema.safeParse({
        blobSha256: row.contentHash,
        filename: row.metadata.originalFilename,
        mimeType: row.mimeType,
        expectedCurrentVersionId: null,
      });
      if (!input.success)
        throw new AppError('CONFLICT', '文档缺少原始内容，无法重解析；请删除后重新上传');
      return createJob(tx, {
        baseId: row.baseId,
        documentId: row.id,
        payload: { type: 'ingest', documentId: row.id, publish: 'draft', input: input.data },
      });
    }
    return createJob(tx, {
      baseId: row.baseId,
      documentId: row.id,
      payload: {
        type: 'reindex',
        baseId: row.baseId,
        documentIds: [row.id],
        chunksOnly: false,
        confirmOverwriteManualChunks: body.confirmOverwriteManualChunks,
      },
    });
  });
  await enqueueKnowledgeJobAfterCommit(deps.log, job);
  await repo.audit.writeAudit(deps.db, deps.log, {
    actor: deps.actor,
    action: 'knowledge.document.reprocessed',
    target: documentId,
    input: { baseId: job.baseId },
    status: 'ok',
    requestId: deps.requestId,
  });
  return { jobId: job.id };
}
