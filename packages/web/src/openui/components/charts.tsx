import { type ComponentProps, type CSSProperties, useContext } from 'react';
import { ChartTooltip, ChartTooltipContent } from '../../components/ui/chart.js';
import { cn } from '../../lib/cn.js';
import { ChartFrameContext } from './charts/chart-frame.js';

function axisStyle(pos: number, viewport: number, gap: number, cap: number) {
  const edge = 8;
  const nearEnd = pos > viewport / 2;
  const offset = Math.max(edge, Math.round(nearEnd ? viewport - pos + gap : pos + gap));
  return { nearEnd, offset, max: Math.max(0, Math.min(cap, viewport - offset - edge)) };
}

/** Recharts 3 的 portal 会跳过自带的定位样式，这里用坐标自行换算成 fixed 位置。 */
function fixedTooltipStyle(
  anchor: HTMLElement | null,
  coordinate: { x?: number; y?: number } | undefined,
): CSSProperties {
  const base: CSSProperties = {
    position: 'fixed',
    zIndex: 50,
    pointerEvents: 'none',
    overflowWrap: 'anywhere',
    maxWidth: 'min(18rem, calc(100vw - 2rem))',
  };
  if (
    !anchor ||
    !coordinate ||
    typeof coordinate.x !== 'number' ||
    typeof coordinate.y !== 'number' ||
    typeof window === 'undefined'
  ) {
    return { ...base, top: 8, left: 8 };
  }
  const rect = anchor.getBoundingClientRect();
  const h = axisStyle(rect.left + coordinate.x, window.innerWidth, 12, 288);
  const y = rect.top + coordinate.y;
  const topDown = y <= window.innerHeight / 2;
  const vOffset = Math.max(8, Math.round(topDown ? y - 12 : window.innerHeight - y + 12));
  return {
    ...base,
    [h.nearEnd ? 'right' : 'left']: h.offset,
    maxWidth: h.max,
    [topDown ? 'top' : 'bottom']: vOffset,
    maxHeight: Math.max(80, window.innerHeight - vOffset - 8),
    overflowY: 'auto',
  };
}

export function FixedTooltipContent({
  coordinate,
  className,
  label,
  ...props
}: ComponentProps<typeof ChartTooltipContent> & {
  coordinate?: { x?: number; y?: number } | undefined;
}) {
  const frame = useContext(ChartFrameContext);
  const tooltipStyle = fixedTooltipStyle(frame?.anchor.current ?? null, coordinate);
  return (
    <ChartTooltipContent
      {...props}
      label={label}
      {...(typeof label === 'string' ? { labelFormatter: () => label } : {})}
      className={cn('min-w-0', className)}
      style={tooltipStyle}
    />
  );
}

export function ChartTooltipPortal(props: ComponentProps<typeof ChartTooltip>) {
  const frame = useContext(ChartFrameContext);
  return <ChartTooltip {...props} portal={frame?.portal ?? null} />;
}
