import { constants as C } from 'node:fs';
import * as F from 'node:fs/promises';
import { join, parse, resolve, sep } from 'node:path';

import { AGENT_DIR_SLUG_INVALID_MESSAGE, fail, sha256Hex } from '@agentport/core';
import * as S from '@agentport/shared';
import { z } from 'zod';

const [F_MODE, D_MODE, MAX_JRN] = [0o600, 0o700, 512 * 1024];
const [OP_RE, SHA_RE] = [/^[A-Za-z0-9_-]{1,128}$/, /^[a-f0-9]{64}$/];
const NOT_REG = '记忆文件必须是普通 Markdown 文件';
const [IDX, isCode] = [S.INDEX_FILE_NAME, S.hasErrorCode];
const R_F = C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK;
const W_F = C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW;
const D_F = C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW;
export type AgentMemoryTarget = Extract<S.MemoryReviewTarget, { kind: 'agent_memory' }>;
const [str, fN] = [z.string(), S.memoryFileNameSchema];
const [sha, b64] = [str.regex(SHA_RE).nullable(), str.nullable()];
const jF = z.object({ name: fN, beforeSha256: sha, afterSha256: sha, beforeBase64: b64 }).strict();
const jT = z.object({ kind: z.literal('agent_memory'), agentId: str.min(1), name: fN }).strict();
const opS = z.enum(['review', 'rollback', 'manual']);
const j1 = { operation: opS, operationId: str.regex(OP_RE), businessId: str.min(1) };
const jSchema = z.object({ ...j1, target: jT, files: z.array(jF).min(1).max(2) }).strict();
export type MemoryJournalEntry = z.infer<typeof jSchema>;
export const bufferSha256 = (b: Buffer | null) => (b === null ? null : sha256Hex(b));
export const journalMatchesTarget = (e: MemoryJournalEntry, t: AgentMemoryTarget) =>
  e.target.agentId === t.agentId && e.target.name === t.name;
const bad: (m: string) => never = (m) => fail('INVALID_INPUT', m);
const badLink: () => never = () => bad('记忆目录与文件不允许符号链接');
const tooBig: () => never = () => fail('PAYLOAD_TOO_LARGE', S.MEMORY_FILE_TOO_LARGE_MESSAGE);
const safeN = (n: string) => (S.isValidMemoryFileName(n) ? n : bad(S.MEMORY_FILE_NAME_INVALID_MESSAGE));
function splitMemoryPath(name: string): { dirs: string[]; file: string } {
  const valid = safeN(name);
  const idx = valid.lastIndexOf('/');
  return idx === -1 ? { dirs: [], file: valid } : { dirs: valid.slice(0, idx).split('/'), file: valid.slice(idx + 1) };
}
const jName = (id: string) => (OP_RE.test(id) ? `${id}.json` : bad('记忆写入操作 ID 非法'));
const noEnt = <T>(p: Promise<T>, fb: T) => p.catch((e) => (isCode(e, 'ENOENT') ? fb : Promise.reject(e)));
const noDir = <T>(p: Promise<T>, fb: T) =>
  p.catch((e) => (isCode(e, 'ENOENT') || isCode(e, 'ENOTDIR') ? fb : Promise.reject(e)));
type DirOp<T> = (d: string, h: F.FileHandle) => Promise<T>;

async function dirPath(h: F.FileHandle) {
  if (process.platform === 'linux') return `/proc/self/fd/${h.fd}`;
  if (process.platform === 'darwin') {
    const { dev, ino } = await h.stat();
    return `/.vol/${dev}/${ino}`;
  }
  throw new Error('Secure memory directory handles are unsupported on this platform');
}
async function openChildDir(h: F.FileHandle, part: string, mk: boolean): Promise<F.FileHandle> {
  const cur = join(await dirPath(h), part);
  if (mk) await F.mkdir(cur, { mode: D_MODE }).catch((e) => (isCode(e, 'EEXIST') ? undefined : Promise.reject(e)));
  const info = await F.lstat(cur);
  if (info.isSymbolicLink()) badLink();
  if (!info.isDirectory()) throw Object.assign(new Error('Memory parent is not a directory'), { code: 'ENOTDIR' });
  return F.open(cur, D_F);
}
async function withSub<T>(r: string, s: string, lf: string, mk: boolean, op: DirOp<T>, dirs: readonly string[] = []) {
  if (!S.slugSchema.safeParse(s).success) bad(AGENT_DIR_SLUG_INVALID_MESSAGE);
  const dir = resolve(r, s, lf);
  const root = parse(dir).root;
  let h = await F.open(root, D_F);
  try {
    const parts = [...dir.slice(root.length).split(sep).filter(Boolean), ...dirs];
    for (const part of parts) {
      const next = await openChildDir(h, part, mk);
      await h.close();
      h = next;
    }
    return await op(await dirPath(h), h);
  } catch (e) {
    if (isCode(e, 'ELOOP')) badLink();
    if (mk && isCode(e, 'ENOTDIR')) bad('记忆父路径已被普通文件占用，无法创建子目录');
    throw e;
  } finally {
    await h.close().catch(() => undefined);
  }
}
const inMem = <T>(r: string, s: string, fb: T, op: DirOp<T>, dirs: readonly string[] = []) =>
  noDir(withSub(r, s, 'agent-memory', false, op, dirs), fb);
const inJrn = <T>(r: string, s: string, fb: T, op: DirOp<T>) => noEnt(withSub(r, s, '.memory-journal', false, op), fb);
async function withRead<T>(file: string, fn: (h: F.FileHandle) => Promise<T>) {
  const h = await F.open(file, R_F);
  try {
    return await fn(h);
  } finally {
    await h.close();
  }
}
async function regFile(target: string) {
  const info = await noEnt(F.lstat(target), null);
  if (!info) return null;
  if (info.isSymbolicLink()) badLink();
  if (!info.isFile()) bad(NOT_REG);
  return info;
}
async function atomicW(dir: string, name: string, pfx: string, data: string | Uint8Array, chk: boolean) {
  const target = join(dir, name);
  if (chk) await regFile(target);
  const tmp = join(dir, `${pfx}.${crypto.randomUUID()}.tmp`);
  let h: F.FileHandle | undefined;
  try {
    h = await F.open(tmp, W_F, F_MODE);
    await h.writeFile(data);
    const updatedAt = (await h.stat()).mtime.toISOString();
    await h.close();
    h = undefined;
    if (chk) await regFile(target);
    await F.rename(tmp, target);
    return updatedAt;
  } catch (err) {
    await h?.close().catch(() => undefined);
    await F.unlink(tmp).catch((ce) => {
      if (chk && !isCode(ce, 'ENOENT')) throw new AggregateError([err, ce], '记忆临时文件清理失败');
    });
    throw err;
  }
}
async function collectMemoryFiles(
  dirHandle: F.FileHandle,
  prefix: string,
  depth: number,
  files: S.MemoryFile[],
): Promise<void> {
  const dir = await dirPath(dirHandle);
  for (const entry of await F.readdir(dir)) {
    if (entry.startsWith('.')) continue;
    const full = join(dir, entry);
    const info = await noEnt(F.lstat(full), null);
    if (!info || info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      if (depth >= S.MEMORY_SUBDIR_MAX_DEPTH || !S.MEMORY_SUBDIR_SEGMENT_PATTERN.test(entry)) continue;
      let child: F.FileHandle | undefined;
      try {
        child = await F.open(full, D_F);
      } catch (e) {
        if (isCode(e, 'ENOENT') || isCode(e, 'ELOOP') || isCode(e, 'ENOTDIR')) continue;
        throw e;
      }
      try {
        await collectMemoryFiles(child, prefix ? `${prefix}/${entry}` : entry, depth + 1, files);
      } finally {
        await child.close().catch(() => undefined);
      }
      continue;
    }
    if (!info.isFile()) continue;
    const rel = prefix ? `${prefix}/${entry}` : entry;
    if (!S.isValidMemoryFileName(rel)) continue;
    files.push({ name: rel, size: info.size, updatedAt: info.mtime.toISOString() });
  }
}
export const listMemoryFiles = (r: string, s: string): Promise<S.MemoryFileList> =>
  inMem(r, s, { files: [], initialized: false }, async (_dir, handle) => {
    const files: S.MemoryFile[] = [];
    await collectMemoryFiles(handle, '', 0, files);
    files.sort((a, b) => (a.name === IDX ? -1 : b.name === IDX ? 1 : a.name.localeCompare(b.name)));
    return { files, initialized: files.some((f) => f.name === IDX) };
  });
export const countMemoryTopics = async (r: string, s: string) =>
  (await listMemoryFiles(r, s)).files.filter((f) => f.name !== IDX).length;
async function readData(r: string, s: string, name: string) {
  const { dirs, file } = splitMemoryPath(name);
  return inMem(
    r,
    s,
    null,
    async (dir) => {
      const target = join(dir, file);
      if (!(await regFile(target))) return null;
      return withRead(target, async (h) => {
        const info = await h.stat();
        if (!info.isFile()) bad(NOT_REG);
        const lim = S.MEMORY_FILE_MAX_BYTES;
        if (info.size > lim) tooBig();
        const buf = Buffer.alloc(lim + 1);
        let sz = 0;
        while (sz < buf.length) {
          const { bytesRead } = await h.read(buf, sz, buf.length - sz, sz);
          if (!bytesRead) break;
          sz += bytesRead;
        }
        if (sz > lim) tooBig();
        return { data: buf.subarray(0, sz), updatedAt: info.mtime.toISOString() };
      });
    },
    dirs,
  );
}
export async function readMemoryFile(r: string, s: string, name: string) {
  const f = await readData(r, s, name);
  return f ? { name, content: f.data.toString('utf8'), updatedAt: f.updatedAt } : null;
}
export const readMemoryFileBytes = async (r: string, s: string, name: string) =>
  (await readData(r, s, name))?.data ?? null;
export async function writeMemoryFile(r: string, s: string, name: string, data: string | Buffer) {
  const { dirs, file } = splitMemoryPath(name);
  if (Buffer.byteLength(data) > S.MEMORY_FILE_MAX_BYTES) tooBig();
  return withSub(r, s, 'agent-memory', true, (d) => atomicW(d, file, '.memory', data, true), dirs);
}
export async function deleteMemoryFile(r: string, s: string, name: string) {
  const { dirs, file } = splitMemoryPath(name);
  return inMem(r, s, false, async (_dir, memHandle) => {
    const stack: Array<{ parent: F.FileHandle; seg: string; child: F.FileHandle }> = [];
    let cur = memHandle;
    try {
      for (const seg of dirs) {
        const next = await noDir(openChildDir(cur, seg, false), null);
        if (!next) return false;
        stack.push({ parent: cur, seg, child: next });
        cur = next;
      }
      const target = join(await dirPath(cur), file);
      if (!(await regFile(target))) return false;
      await F.unlink(target);
      while (true) {
        const frame = stack.pop();
        if (!frame) break;
        await frame.child.close().catch(() => undefined);
        const parentDir = await dirPath(frame.parent);
        const removed = await F.rmdir(join(parentDir, frame.seg))
          .then(() => true)
          .catch((e) =>
            isCode(e, 'ENOTEMPTY') || isCode(e, 'EEXIST') || isCode(e, 'ENOENT') ? false : Promise.reject(e),
          );
        if (!removed) break;
      }
      return true;
    } catch (e) {
      if (isCode(e, 'ELOOP')) badLink();
      throw e;
    } finally {
      while (true) {
        const frame = stack.pop();
        if (!frame) break;
        await frame.child.close().catch(() => undefined);
      }
    }
  });
}
export const listMemoryJournals = (r: string, s: string): Promise<MemoryJournalEntry[]> =>
  inJrn(r, s, [], async (dir) => {
    const out: MemoryJournalEntry[] = [];
    for (const name of await F.readdir(dir)) {
      if (!name.endsWith('.json')) continue;
      const opId = name.slice(0, -5);
      if (!OP_RE.test(opId)) continue;
      const file = join(dir, jName(opId));
      const inv = () => new Error(`Memory write journal is invalid: ${file}`);
      const info = await F.lstat(file);
      if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_JRN) throw inv();
      const text = await withRead(file, (h) => h.readFile('utf8'));
      const parsed = (() => {
        try {
          return JSON.parse(text) as unknown;
        } catch {
          throw inv();
        }
      })();
      const entry = jSchema.safeParse(parsed);
      if (!entry.success || entry.data.operationId !== opId) throw inv();
      out.push(entry.data);
    }
    return out;
  });
export async function writeMemoryJournal(r: string, s: string, entry: MemoryJournalEntry) {
  jSchema.parse(entry);
  const body = JSON.stringify(entry);
  if (Buffer.byteLength(body, 'utf8') > MAX_JRN) throw new Error('memory write journal exceeds its size limit');
  const name = jName(entry.operationId);
  await withSub(r, s, '.memory-journal', true, async (dir) => {
    await F.chmod(dir, D_MODE);
    await atomicW(dir, name, `.${name}`, body, false);
  });
}
export const deleteMemoryJournal = (r: string, s: string, opId: string) =>
  inJrn(r, s, undefined, (d) => noEnt(F.unlink(join(d, jName(opId))), undefined));
