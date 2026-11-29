import { type OpenUIError, useRendererQuery } from '@openuidev/react-lang';
import { CircleAlert, CircleCheck, RefreshCw } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { Button } from '../components/ui/button.js';
import { errorMessage } from '../lib/api.js';
import { cn } from '../lib/cn.js';

function RendererAlert({
  tone,
  children,
  action,
}: {
  tone: 'warning' | 'danger';
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div
      role="alert"
      className={cn(
        'flex items-start gap-2 rounded-card border border-line px-3 py-2 text-xs text-fg',
        tone === 'danger' ? 'bg-danger-soft' : 'bg-chip',
      )}
    >
      <CircleAlert
        className={cn(
          'mt-0.5 size-3.5 shrink-0',
          tone === 'danger' ? 'text-danger' : 'text-warning',
        )}
        aria-hidden="true"
      />
      <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">{children}</div>
      {action}
    </div>
  );
}

export function QueryFailure() {
  const { errors, isLoading, retry } = useRendererQuery();
  return (
    <RendererAlert
      tone="warning"
      action={
        <Button
          variant="outline"
          size="sm"
          className="shrink-0"
          disabled={isLoading || errors.length === 0}
          onClick={retry}
        >
          <RefreshCw className="size-3.5" aria-hidden="true" />
          重试
        </Button>
      }
    >
      {errors.map((error) => (
        <p key={`${error.statementId ?? ''}-${error.code}-${error.message}`}>{error.message}</p>
      ))}
    </RendererAlert>
  );
}

export function Diagnostics({ errors }: { errors: OpenUIError[] }) {
  return (
    <RendererAlert tone="danger">
      <p className="font-medium">这段界面有内容没有显示出来</p>
      {errors.map((error) => (
        <p key={`${error.source}-${error.statementId ?? ''}-${error.code}-${error.message}`}>
          {error.message}
        </p>
      ))}
    </RendererAlert>
  );
}

export function ApprovalEntry({
  approvals,
  approved,
  conversationId,
  onApprove,
}: {
  approvals: Array<{ approvalId: string; toolName: string }>;
  approved: ReadonlySet<string>;
  conversationId?: string;
  onApprove: (approvalId: string) => Promise<void>;
}) {
  const [failure, setFailure] = useState<string | null>(null);
  return (
    <div className="flex flex-col gap-2">
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {approvals.map(({ approvalId, toolName }) => {
          const done = approved.has(approvalId);
          return (
            <li
              key={approvalId}
              className="flex flex-wrap items-center gap-2 rounded-card border border-line bg-chip px-3 py-2 text-xs text-fg"
            >
              {done ? (
                <CircleCheck className="size-3.5 shrink-0 text-success" aria-hidden="true" />
              ) : (
                <CircleAlert className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
              )}
              <div className="min-w-0 flex-1 basis-48 [overflow-wrap:anywhere]">
                工具 <code className="font-mono">{toolName}</code>{' '}
                {done
                  ? '已批准；本次调用不会自动重放，请重试查询或重新点击原操作。'
                  : '需要批准后才能调用。批准后请重试查询或重新点击原操作；本次调用不会自动重放。'}{' '}
                <span className="text-muted-foreground">
                  批准在本会话内有效，8 小时后需重新批准。
                </span>
              </div>
              {done ? null : (
                <Button
                  size="sm"
                  disabled={!conversationId}
                  pendingAnnouncement={`正在批准 ${toolName}`}
                  data-agent-confirm={`批准工具 ${toolName} 在本会话内调用（8 小时内有效）`}
                  onClick={async () => {
                    setFailure(null);
                    try {
                      await onApprove(approvalId);
                    } catch (error: unknown) {
                      setFailure(errorMessage(error));
                    }
                  }}
                >
                  {(state) => (
                    <>
                      <span data-show="idle" hidden={state.pending}>
                        批准 {toolName}
                      </span>
                      <span data-show="pending" hidden={!state.pending}>
                        批准中…
                      </span>
                    </>
                  )}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      {failure ? (
        <p role="alert" className="text-xs text-danger">
          {failure}
        </p>
      ) : null}
    </div>
  );
}
