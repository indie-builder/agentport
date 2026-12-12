import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import * as Bun from 'bun';

export type ModelUsageLike = {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
};

export type CostBaseline = {
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
};

export const ZERO_BASELINE: CostBaseline = {
  costUsd: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
};

const COST_TAIL_CHUNK_BYTES = 64 * 1024;
const UTF8_DECODER = new TextDecoder();

export function tokenUsage(usage: Record<string, ModelUsageLike> | undefined) {
  if (!usage) return {};
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  let seen = false;
  let seenCache = false;
  for (const u of Object.values(usage)) {
    if (typeof u.inputTokens === 'number') {
      inputTokens += u.inputTokens;
      seen = true;
    }
    if (typeof u.outputTokens === 'number') {
      outputTokens += u.outputTokens;
      seen = true;
    }
    if (typeof u.cacheReadInputTokens === 'number') {
      cacheReadTokens += u.cacheReadInputTokens;
      seenCache = true;
    }
    if (typeof u.cacheCreationInputTokens === 'number') {
      cacheCreationTokens += u.cacheCreationInputTokens;
      seenCache = true;
    }
  }
  return {
    ...(seen ? { inputTokens, outputTokens } : {}),
    ...(seenCache ? { cacheReadTokens, cacheCreationTokens } : {}),
  };
}

export async function findTranscript(projectsDir: string, sessionId: string) {
  for (const d of await readdir(projectsDir).catch(() => [])) {
    const file = join(projectsDir, d, `${sessionId}.jsonl`);
    if ((await stat(file).catch(() => null))?.isFile()) return file;
  }
  return null;
}

function parseCostStateLine(line: string, sessionId: string): CostBaseline | null {
  if (!line.includes('"cost-state"')) return null;
  try {
    const r = JSON.parse(line) as Record<string, unknown>;
    if (r.type !== 'cost-state' || r.sessionId !== sessionId) return null;
    const tok = tokenUsage(r.modelUsage as Record<string, ModelUsageLike> | undefined);
    const c = r.totalCostUSD;
    return {
      costUsd: typeof c === 'number' && Number.isFinite(c) && c >= 0 ? c : 0,
      inputTokens: tok.inputTokens ?? 0,
      outputTokens: tok.outputTokens ?? 0,
      cacheReadTokens: tok.cacheReadTokens ?? 0,
      cacheCreationTokens: tok.cacheCreationTokens ?? 0,
    };
  } catch {
    return null;
  }
}

export async function readCostBaseline(transcriptPath: string, sessionId: string): Promise<CostBaseline> {
  const file = Bun.file(transcriptPath);
  const size = await file
    .stat()
    .then((s) => s.size)
    .catch(() => 0);
  if (size <= 0) return ZERO_BASELINE;
  let pos = size;
  let carry = new Uint8Array(0);
  while (pos > 0) {
    const start = Math.max(0, pos - COST_TAIL_CHUNK_BYTES);
    const chunk = await file
      .slice(start, pos)
      .bytes()
      .catch(() => null);
    if (!chunk) return ZERO_BASELINE;
    pos = start;
    let buf: Uint8Array;
    if (carry.byteLength > 0) {
      buf = new Uint8Array(chunk.byteLength + carry.byteLength);
      buf.set(chunk, 0);
      buf.set(carry, chunk.byteLength);
    } else {
      buf = chunk;
    }
    let end = buf.byteLength;
    for (let i = buf.byteLength - 1; i >= 0; i -= 1) {
      if (buf[i] === 0x0a) {
        if (i + 1 < end) {
          const parsed = parseCostStateLine(UTF8_DECODER.decode(buf.subarray(i + 1, end)), sessionId);
          if (parsed) return parsed;
        }
        end = i;
      }
    }
    if (pos === 0) {
      if (end > 0) {
        const parsed = parseCostStateLine(UTF8_DECODER.decode(buf.subarray(0, end)), sessionId);
        if (parsed) return parsed;
      }
      break;
    }
    carry = buf.slice(0, end);
  }
  return ZERO_BASELINE;
}
