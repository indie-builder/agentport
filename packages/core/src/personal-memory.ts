import { chmod, lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { PERSONAL_MEMORY_FILENAME } from '@agentport/shared';
import { sha256Hex } from './hash.js';
import { lstatOrNull, writeFileAtomic } from './safe-fs.js';
import { WORKSPACE_DIR_MODE, WORKSPACE_FILE_MODE } from './workspace-input.js';

export function personalMemoryDir(workspacesDir: string, businessId: string): string {
  return join(workspacesDir, '_users', sha256Hex(businessId));
}

export function personalMemoryPath(workspacesDir: string, businessId: string): string {
  return join(personalMemoryDir(workspacesDir, businessId), PERSONAL_MEMORY_FILENAME);
}

export async function writePersonalMemoryProjection(
  workspacesDir: string,
  businessId: string,
  content: string,
): Promise<void> {
  const dir = personalMemoryDir(workspacesDir, businessId);
  for (const target of [join(dir, '..'), dir]) {
    await mkdir(target, { recursive: true, mode: WORKSPACE_DIR_MODE });
    const info = await lstat(target);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error(`Personal memory path must be a real directory: ${target}`);
    }
    await chmod(target, WORKSPACE_DIR_MODE);
  }
  const file = personalMemoryPath(workspacesDir, businessId);
  const existing = await lstatOrNull(file);
  if (
    existing !== null &&
    (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1)
  ) {
    throw new Error(`Personal memory file must be a regular file without links: ${file}`);
  }
  await writeFileAtomic(file, content, {
    mode: WORKSPACE_FILE_MODE,
    tempPath: join(
      dir,
      `.${PERSONAL_MEMORY_FILENAME}.${crypto.getRandomValues(new Uint8Array(8)).toHex()}.tmp`,
    ),
  });
}
