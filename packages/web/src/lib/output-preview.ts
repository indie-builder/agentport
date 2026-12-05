export type SharePreviewKind = 'markdown' | 'code' | 'image' | 'pdf' | 'none';
const mime = (m: string) => m.split(';')[0]?.trim().toLowerCase() ?? '';

export function outputPreviewKind(m: string): 'markdown' | 'text' | 'image' | 'pdf' | 'binary' {
  const t = mime(m);
  if (t === 'text/markdown') return 'markdown';
  if (/^image\/(png|jpeg|gif|webp)$/.test(t)) return 'image';
  if (t === 'application/pdf') return 'pdf';
  return /^(text\/|application\/json$|image\/svg\+xml$)/.test(t) ? 'text' : 'binary';
}

export const outputSelectionMode = (m: string): 'read' | 'source' =>
  outputPreviewKind(m) === 'markdown' ? 'read' : 'source';

export function sharePreviewKind(m: string): SharePreviewKind {
  if (mime(m) === 'text/x-markdown') return 'markdown';
  const k = outputPreviewKind(m);
  return k === 'text' ? 'code' : k === 'binary' ? 'none' : k;
}
