const SIZES = {
  standard: { cls: 'size-24', px: 96 },
  compact: { cls: 'size-16', px: 64 },
  error: { cls: 'size-36', px: 144 },
} as const;

export function BusinessIllustration({
  name,
  size = 'standard',
}: {
  name:
    | 'knowledge'
    | 'documents'
    | 'tools'
    | 'search'
    | 'schedule'
    | 'runs'
    | 'memory'
    | 'outputs'
    | 'agents'
    | 'review'
    | 'sharing'
    | 'not-found';
  size?: keyof typeof SIZES;
}) {
  const { cls, px } = SIZES[size];
  return (
    <img
      src={`/brand/business/${name}.webp`}
      alt=""
      aria-hidden="true"
      width={px}
      height={px}
      className={`${cls} shrink-0 object-contain`}
    />
  );
}
