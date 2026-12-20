const AVATAR_TONES = [
  'bg-avatar-1',
  'bg-avatar-2',
  'bg-avatar-3',
  'bg-avatar-4',
  'bg-avatar-5',
  'bg-avatar-6',
] as const;

export function pickAvatarTone(seed: string): string {
  let n = 0;
  for (const ch of seed) n = (n + (ch.codePointAt(0) ?? 0)) % 9973;
  return AVATAR_TONES[n % AVATAR_TONES.length] ?? AVATAR_TONES[0];
}
