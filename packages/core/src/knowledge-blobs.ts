import { mkdir, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { hasErrorCode } from '@agentport/shared';
import { knowledgeBlobPath } from './knowledge-paths.js';
import { writeFileAtomic } from './safe-fs.js';

export async function writeKnowledgeBlob(
  knowledgeDir: string,
  sha: string,
  data: Uint8Array,
): Promise<void> {
  const target = knowledgeBlobPath(knowledgeDir, sha);
  await mkdir(dirname(target), { recursive: true });
  await writeFileAtomic(target, data, { tempPath: `${target}.tmp-${crypto.randomUUID()}` });
}

export async function ensureKnowledgeBlob(
  knowledgeDir: string,
  sha: string,
  data: Uint8Array,
): Promise<void> {
  const existing = await stat(knowledgeBlobPath(knowledgeDir, sha)).catch((error: unknown) => {
    if (hasErrorCode(error, 'ENOENT')) return null;
    throw error;
  });
  if (existing === null) await writeKnowledgeBlob(knowledgeDir, sha, data);
}
