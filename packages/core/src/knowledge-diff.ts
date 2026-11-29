function unmatchedLines(base: string[], target: string[]): string[] {
  const counts = new Map<string, number>();
  for (const line of base) counts.set(line, (counts.get(line) ?? 0) + 1);
  const diff: string[] = [];
  for (const line of target) {
    const count = counts.get(line) ?? 0;
    if (count > 0) counts.set(line, count - 1);
    else diff.push(line);
  }
  return diff;
}

export function diffLines(from: string, to: string): { added: string[]; removed: string[] } {
  const fromLines = from.split('\n');
  const toLines = to.split('\n');
  return { added: unmatchedLines(fromLines, toLines), removed: unmatchedLines(toLines, fromLines) };
}

export function diffLinesOrdered(from: string, to: string): { added: string[]; removed: string[] } {
  const fromLines = from.split('\n');
  const toLines = to.split('\n');
  if (fromLines.length * toLines.length > 4_000_000) return diffLines(from, to);

  const rows = fromLines.length;
  const cols = toLines.length;
  const width = cols + 1;
  const lcs = new Uint32Array((rows + 1) * width);
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = cols - 1; j >= 0; j -= 1) {
      lcs[i * width + j] =
        fromLines[i] === toLines[j]
          ? (lcs[(i + 1) * width + j + 1] ?? 0) + 1
          : Math.max(lcs[(i + 1) * width + j] ?? 0, lcs[i * width + j + 1] ?? 0);
    }
  }
  const added: string[] = [];
  const removed: string[] = [];
  let i = 0;
  let j = 0;
  while (i < rows && j < cols) {
    if (fromLines[i] === toLines[j]) {
      i += 1;
      j += 1;
    } else if ((lcs[(i + 1) * width + j] ?? 0) >= (lcs[i * width + j + 1] ?? 0))
      removed.push(fromLines[i++] ?? '');
    else added.push(toLines[j++] ?? '');
  }
  while (i < rows) removed.push(fromLines[i++] ?? '');
  while (j < cols) added.push(toLines[j++] ?? '');
  return { added, removed };
}
