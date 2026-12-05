export function uniquePath(path: string, used: Set<string>, token: string): string {
  if (!used.has(path)) {
    used.add(path);
    return path;
  }
  const dot = path.lastIndexOf('.');
  const out = dot > 0 ? `${path.slice(0, dot)} [${token}]${path.slice(dot)}` : `${path} [${token}]`;
  used.add(out);
  return out;
}

export const trimSlash = (value: string): string => value.replace(/\/+$/, '');

export const isSafeSegment = (segment: string, rejectEncodedSlash = false): boolean =>
  segment !== '' &&
  segment !== '.' &&
  segment !== '..' &&
  !segment.includes('/') &&
  !segment.includes('\\') &&
  !segment.includes('\0') &&
  (!rejectEncodedSlash || !/%2f|%5c/i.test(segment));

export function assertCanonicalSegments(segments: readonly string[], message: string): void {
  for (const seg of segments) {
    if (!isSafeSegment(seg, true)) throw new Error(message);
  }
}

export function sanitizeSegment(value: string, fallback: string): string {
  const cleaned = value
    .replace(/[\\/:*?"<>|]+/g, '-')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: filenames must never carry control chars
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, 120)
    .trim();
  return cleaned === '' ? fallback : cleaned;
}
