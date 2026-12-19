import { cn } from '../../../lib/cn.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '../../ui/tooltip.js';

export interface MinimapEntry {
  turnId: string;
  turnIndex: number;
  label: string;
}

export function QuestionMinimap(p: {
  entries: readonly MinimapEntry[];
  activeTurnId: string | null;
  onJump: (entry: MinimapEntry) => void;
}) {
  if (p.entries.length < 3) return null;

  return (
    <nav
      aria-label="对话问题导航"
      className="pointer-events-auto absolute top-1/2 right-2.5 z-10 hidden -translate-y-1/2 flex-col items-end gap-1.5 rounded-pill py-2 xl:flex"
    >
      {p.entries.map((entry, idx) => {
        const active = entry.turnId === p.activeTurnId;
        const preview = entry.label.trim().replace(/\s+/g, ' ');
        const short = preview.length > 72 ? `${preview.slice(0, 72)}…` : preview || `第 ${idx + 1} 轮提问`;
        return (
          <Tooltip key={entry.turnId}>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-label={`跳转到第 ${idx + 1} 轮提问：${short}`}
                  aria-current={active ? 'location' : undefined}
                  onClick={() => p.onJump(entry)}
                  className="group flex h-3 items-center justify-end px-1 py-1 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                >
                  <span
                    className={cn(
                      'block h-0.5 rounded-pill transition-[width,background-color,opacity] duration-150 ease-out-soft',
                      active ? 'w-5 bg-fg' : 'w-2.5 bg-line-strong group-hover:w-4 group-hover:bg-muted-foreground',
                    )}
                  />
                </button>
              }
            />
            <TooltipContent side="left" sideOffset={8} className="max-w-64">
              <span className="font-mono text-2xs opacity-75">#{idx + 1}</span>
              <span className="truncate">{short}</span>
            </TooltipContent>
          </Tooltip>
        );
      })}
    </nav>
  );
}
