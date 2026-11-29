import { createStdinLines as createRawStdinLines } from './ndjson-stream.js';

export const createStdinLines = createRawStdinLines;

/** 只取第一行，不读 EOF：宿主写完任务后保持 stdin 打开。 */
export async function readTask(label: string): Promise<unknown> {
  const stdin = createStdinLines();
  for (let line = await stdin.next(); line !== null; line = await stdin.next()) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return JSON.parse(trimmed);
  }
  throw new Error(`stdin closed before the ${label} arrived`);
}
