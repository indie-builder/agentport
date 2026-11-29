import { type AsrProfile, embedImages, embedTexts } from '@agentport/core';
import { repo } from '@agentport/db';
import { KNOWLEDGE_EMBEDDING_DIMENSIONS, supportsKnowledgeImageVectors } from '@agentport/shared';
import { checkAborted, withModelRetry } from './errors.js';
import { type KnowledgeBaseRow, type KnowledgeDeps, runBounded } from './types.js';

const EMBED_BATCH = 32;

export interface EmbeddingClient {
  profileId: string;
  imageVectors: boolean;
  embed: (texts: string[], signal?: AbortSignal) => Promise<number[][]>;
  embedImage: (
    image: { mimeType: string; dataBase64: string },
    signal?: AbortSignal,
  ) => Promise<number[]>;
}

async function loadEnabledProfile(
  deps: KnowledgeDeps,
  profileId: string,
  kind: 'embedding' | 'asr',
) {
  const profile = await repo.knowledge.getModelProfileWithSecret(deps.db, profileId);
  if (profile?.kind !== kind || !profile.enabled) return null;
  const apiKey = profile.secretsEncrypted
    ? (await deps.decrypt(profile.secretsEncrypted)).apiKey
    : undefined;
  return { profile, apiKey };
}

export async function embeddingClient(
  deps: KnowledgeDeps,
  profileId: string,
): Promise<EmbeddingClient> {
  const loaded = await loadEnabledProfile(deps, profileId, 'embedding');
  if (!loaded) throw new Error('embedding profile 不可用');
  const { profile, apiKey } = loaded;
  const settings = {
    endpointUrl: profile.endpointUrl,
    model: profile.model,
    dimensions: KNOWLEDGE_EMBEDDING_DIMENSIONS,
    ...(apiKey ? { apiKey } : {}),
    embeddingProtocol: profile.embeddingProtocol,
    imageInputEnabled: profile.imageInputEnabled,
  };
  return {
    profileId: profile.id,
    imageVectors: supportsKnowledgeImageVectors({
      protocol: profile.embeddingProtocol,
      model: profile.model,
      supportsImageInput: profile.imageInputEnabled,
    }),
    embed: (texts, signal) => withModelRetry(() => embedTexts(settings, texts, signal), signal),
    embedImage: (image, signal) =>
      withModelRetry(async () => {
        const [vector] = await embedImages(settings, [image], signal);
        if (!vector) throw new Error('图片向量返回为空');
        return vector;
      }, signal),
  };
}

export async function embedAll(
  client: EmbeddingClient,
  texts: string[],
  signal: AbortSignal,
): Promise<number[][]> {
  const batches = Array.from({ length: Math.ceil(texts.length / EMBED_BATCH) }, (_, index) =>
    texts.slice(index * EMBED_BATCH, (index + 1) * EMBED_BATCH),
  );
  const vectors = await runBounded(batches, signal, (batch, taskSignal) => {
    checkAborted(taskSignal);
    return client.embed(batch, taskSignal);
  });
  return vectors.flat();
}

export async function resolveAsrProfile(
  deps: KnowledgeDeps,
  base: KnowledgeBaseRow,
): Promise<{ profile: AsrProfile; name: string } | undefined> {
  if (!base.asrProfileId) return undefined;
  const loaded = await loadEnabledProfile(deps, base.asrProfileId, 'asr');
  if (!loaded) return undefined;
  const { profile, apiKey } = loaded;
  return {
    profile: {
      endpointUrl: profile.endpointUrl,
      model: profile.model,
      ...(apiKey ? { apiKey } : {}),
    },
    name: profile.name,
  };
}
