import type { OutputFile, OutputStatus } from '@agentport/shared';
import { FileText } from 'lucide-react';
import { cn } from '../../lib/cn.js';
import { outputSelectionMode } from '../../lib/output-preview.js';
import type { OutputSelection } from '../chat/conversation-outputs.js';
import { Button } from '../ui/button.js';

const LABEL: Record<OutputStatus, string | null> = {
  succeeded: null,
  failed: '失败',
  cancelled: '已停止',
  timeout: '超时',
};

export function RunOutputs(p: { files: OutputFile[]; onSelect: (s: OutputSelection) => void }) {
  if (!p.files.length) return null;
  return (
    <ul
      aria-label="本轮成果"
      className="m-0 flex min-w-0 list-none flex-wrap items-center gap-1 p-0"
    >
      {p.files.map((f) => (
        <li key={`${f.runId}:${f.path}`} className="min-w-0 max-w-full">
          <Button
            variant="muted"
            size="sm"
            title={f.path}
            className="max-w-full min-w-0 justify-start"
            onClick={() =>
              p.onSelect({ runId: f.runId, path: f.path, mode: outputSelectionMode(f.mediaType) })
            }
          >
            <span className="flex min-w-0 flex-1 items-center gap-1.5 font-normal">
              <FileText className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{f.path}</span>
              {LABEL[f.status] && (
                <span
                  className={cn(
                    'shrink-0 text-xs',
                    f.status === 'failed' ? 'text-danger' : 'text-muted-foreground',
                  )}
                >
                  {LABEL[f.status]}
                </span>
              )}
            </span>
          </Button>
        </li>
      ))}
    </ul>
  );
}
