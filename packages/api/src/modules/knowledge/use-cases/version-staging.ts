import { mkdir, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  AppError,
  knowledgeVersionDir,
  knowledgeVersionImagesDir,
  knowledgeVersionMarkdownPath,
  sha256Hex,
} from '@agentport/core';
import { type Database, repo } from '@agentport/db';
import type { KnowledgeFaq } from '@agentport/shared';
import { createJob, enqueueKnowledgeJobAfterCommit, storeBlob } from '../service.js';
import { copyVersionImages, type KnowledgeDeps, notFound } from './shared.js';

export async function stageVersionFiles(
  knowledgeDir: string,
  documentId: string,
  versionId: string,
  markdown: string,
  source?: {
    documentId: string;
    versionId: string;
    images: Array<{ name: string }>;
  },
): Promise<string> {
  const dir = knowledgeVersionDir(knowledgeDir, documentId, versionId);
  try {
    await mkdir(dir, { recursive: true });
    await Bun.write(knowledgeVersionMarkdownPath(knowledgeDir, documentId, versionId), markdown);
    if (source && source.images.length > 0) {
      await copyVersionImages(
        knowledgeVersionImagesDir(knowledgeDir, source.documentId, source.versionId),
        knowledgeVersionImagesDir(knowledgeDir, documentId, versionId),
        source.images,
      );
    }
    return dir;
  } catch (err) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

export async function discardUncommittedVersion(
  db: Database,
  dir: string,
  versionId: string,
): Promise<void> {
  try {
    if (await repo.knowledge.getVersion(db, versionId)) return;
  } catch {
    return;
  }
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
}

function faqMarkdown(faq: KnowledgeFaq): string {
  return [`# ${faq.question}`, ...faq.answers.filter((a) => a.trim().length > 0)].join('\n\n');
}

export async function stageFaqVersionFiles(
  deps: KnowledgeDeps,
  documentId: string,
  versionId: string,
  faq: KnowledgeFaq,
) {
  const markdown = faqMarkdown(faq);
  const faqJson = JSON.stringify(faq, null, 2);
  const markdownPath = knowledgeVersionMarkdownPath(
    deps.config.KNOWLEDGE_DIR,
    documentId,
    versionId,
  );
  const blobSha = await storeBlob(deps.config.KNOWLEDGE_DIR, Buffer.from(faqJson, 'utf8'));
  await mkdir(dirname(markdownPath), { recursive: true });
  await Bun.write(markdownPath, markdown);
  return {
    blobSha,
    markdownSha256: sha256Hex(markdown),
    sizeBytes: Buffer.byteLength(faqJson, 'utf8'),
  };
}

export async function enqueueChunkReindex(
  deps: KnowledgeDeps,
  baseId: string,
  documentId: string,
): Promise<string> {
  const job = await createJob(deps.db, {
    baseId,
    documentId,
    payload: {
      type: 'reindex',
      baseId,
      documentIds: [documentId],
      chunksOnly: true,
      confirmOverwriteManualChunks: false,
    },
  });
  await enqueueKnowledgeJobAfterCommit(deps.log, job);
  return job.id;
}

export async function assignDocumentTags(
  db: Database,
  baseId: string,
  documentId: string,
  tags: string[],
): Promise<void> {
  const tagIds =
    tags.length === 0 ? [] : (await repo.knowledge.upsertTags(db, baseId, tags)).map((t) => t.id);
  await repo.knowledge.setDocumentTags(db, documentId, tagIds);
}

export async function requireActiveBase(deps: KnowledgeDeps, id: string, disabledMessage: string) {
  const base = await repo.knowledge.getBase(deps.db, id);
  if (!base) notFound('知识库');
  if (base.status !== 'active') throw new AppError('CONFLICT', disabledMessage);
  return base;
}
