import { mkdir } from 'node:fs/promises';
import {
  knowledgeVersionDir,
  knowledgeVersionImagePath,
  knowledgeVersionImagesDir,
  knowledgeVersionMarkdownPath,
} from '@agentport/core';
import {
  type KnowledgeImageProcessing,
  knowledgeImageChunkMetadataSchema,
} from '@agentport/shared';
import { describeKnowledgeImage } from '../image-processing.js';
import type { ParsedImage } from '../parsing.js';
import type { EmbeddingClient } from './embedding.js';
import { checkAborted, describeKnowledgeError } from './errors.js';
import {
  type ChunkDraft,
  type IngestionDocument,
  type KnowledgeDeps,
  runBounded,
} from './types.js';

export async function writeParsed(
  knowledgeDir: string,
  documentId: string,
  versionId: string,
  parsed: IngestionDocument,
): Promise<void> {
  await mkdir(knowledgeVersionDir(knowledgeDir, documentId, versionId), { recursive: true });
  await Bun.write(
    knowledgeVersionMarkdownPath(knowledgeDir, documentId, versionId),
    parsed.markdown,
  );
  if (parsed.images.length === 0) return;
  await mkdir(knowledgeVersionImagesDir(knowledgeDir, documentId, versionId), { recursive: true });
  for (const image of parsed.images) {
    await Bun.write(
      knowledgeVersionImagePath(knowledgeDir, documentId, versionId, image.name),
      image.data,
    );
  }
}

function imageChunk(
  image: ParsedImage,
  role: 'ocr' | 'caption' | 'vector',
  content: string,
  extra?: Partial<ChunkDraft>,
): ChunkDraft {
  return {
    kind: 'image',
    heading: null,
    content,
    pageFrom: image.page,
    pageTo: image.page,
    locator: { pageFrom: image.page, pageTo: image.page },
    metadata: knowledgeImageChunkMetadataSchema.parse({
      image: { name: image.name, mimeType: image.mimeType, page: image.page },
      imageRole: role,
    }),
    ...extra,
  };
}

export async function imageDrafts(
  deps: KnowledgeDeps,
  client: EmbeddingClient,
  parsed: IngestionDocument,
  settings: KnowledgeImageProcessing,
  signal: AbortSignal,
): Promise<{ drafts: ChunkDraft[]; warnings: Map<string, string[]> }> {
  const drafts: ChunkDraft[] = [];
  const warnings = new Map<string, string[]>();
  const vectorEnabled = settings.imageVectorEnabled && client.imageVectors;
  const vectorWarning =
    settings.imageVectorEnabled && !client.imageVectors
      ? '图片向量已跳过：当前 embedding profile 不是 cohere_v2/embed-v4.0 或未开启图片输入'
      : null;

  const results = await runBounded(parsed.images, signal, async (image, taskSignal) => {
    checkAborted(taskSignal);
    const described = await describeKnowledgeImage(
      { image: { mimeType: image.mimeType, data: image.data }, settings, signal: taskSignal },
      {
        ...(deps.imageQueryFn === undefined ? {} : { queryFn: deps.imageQueryFn }),
        anthropicBaseUrl: deps.anthropicBaseUrl,
      },
    );
    checkAborted(taskSignal);
    const own = [...described.warnings, ...(vectorWarning ? [vectorWarning] : [])];
    if (described.ocr === null && described.caption === null) {
      throw new Error(`图片 ${image.name} 没有可用的 OCR 或描述：${own.join('; ')}`);
    }
    const ownDrafts: ChunkDraft[] = [];
    if (described.ocr !== null) ownDrafts.push(imageChunk(image, 'ocr', described.ocr));
    if (described.caption !== null) ownDrafts.push(imageChunk(image, 'caption', described.caption));
    const description = described.caption ?? described.ocr ?? '';
    if (vectorEnabled) {
      try {
        const embedding = await client.embedImage(
          { mimeType: image.mimeType, dataBase64: Buffer.from(image.data).toString('base64') },
          taskSignal,
        );
        ownDrafts.push(imageChunk(image, 'vector', description, { searchText: '', embedding }));
      } catch (err) {
        if (taskSignal.aborted) throw err;
        ownDrafts.push(
          imageChunk(image, 'vector', description, { searchText: '', embedding: null }),
        );
        own.push(`图片向量失败，已降级为描述检索：${describeKnowledgeError(err)}`);
      }
    }
    return { name: image.name, drafts: ownDrafts, warnings: own };
  });

  for (const result of results) {
    drafts.push(...result.drafts);
    if (result.warnings.length > 0) warnings.set(result.name, result.warnings);
  }
  return { drafts, warnings };
}

export function withParentChunks(drafts: ChunkDraft[]): ChunkDraft[] {
  const groups: Array<{ heading: string | null; image: boolean; members: ChunkDraft[] }> = [];
  for (const draft of drafts) {
    const last = groups.at(-1);
    if (
      last &&
      !last.image &&
      draft.kind !== 'image' &&
      last.heading !== null &&
      last.heading === draft.heading
    ) {
      last.members.push(draft);
    } else {
      groups.push({ heading: draft.heading, image: draft.kind === 'image', members: [draft] });
    }
  }
  const output: ChunkDraft[] = [];
  for (const { heading, members } of groups) {
    if (heading === null || members.length === 1) {
      output.push(...members);
      continue;
    }
    const pages = members
      .flatMap((member) => [member.pageFrom, member.pageTo])
      .filter((page): page is number => typeof page === 'number');
    const parentOrdinal = output.length;
    output.push({
      kind: 'text',
      heading,
      content: members.map((member) => member.content).join('\n\n'),
      pageFrom: pages.length > 0 ? Math.min(...pages) : null,
      pageTo: pages.length > 0 ? Math.max(...pages) : null,
      indexRole: 'parent',
      searchText: '',
      embedding: null,
    });
    for (const member of members) output.push({ ...member, indexRole: 'leaf', parentOrdinal });
  }
  return output;
}
