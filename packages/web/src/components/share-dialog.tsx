import { Share2 } from 'lucide-react';
import { useState } from 'react';

import { copyTextToClipboard } from '../lib/chat-steering.js';
import { formatDateTime } from '../lib/format.js';
import { useCreateOutputShare, useOutputShares, useRevokeOutputShare } from '../lib/queries.js';
import { toastError, toastSuccess } from '../lib/toast.js';
import { CopyButton } from './copy-button.js';
import { DialogShell } from './dialog-shell.js';
import { ErrorState, LoadingState } from './states.js';
import { StatusBadge } from './status-badge.js';
import { Button } from './ui/button.js';
import { Dialog, DialogTrigger } from './ui/dialog.js';

export function ShareDialog({
  conversationId,
  runId,
  path,
  createdAt,
  restricted = false,
}: {
  conversationId: string;
  runId: string;
  path: string;
  createdAt: string | null;
  restricted?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const shares = useOutputShares(open ? conversationId : null, open ? runId : null, open ? path : null);
  const create = useCreateOutputShare();
  const revoke = useRevokeOutputShare();
  const items = shares.data?.items ?? [];
  const active = items.filter((s) => s.revokedAt === null);
  const pending = create.isPending || revoke.isPending;

  const createAndCopy = () => {
    if (restricted) return;
    create.mutate(
      { conversationId, runId, path },
      {
        onSuccess: async (share) => {
          const url = `${window.location.origin}${share.urlPath}`;
          const copied = await copyTextToClipboard(url);
          toastSuccess(copied ? '分享链接已创建并复制' : '分享链接已创建，请手动复制');
        },
        onError: toastError,
      },
    );
  };

  if (restricted) {
    return (
      <Button
        variant="outline"
        size="sm"
        disabled
        title="该会话包含受限数据域查询结果，禁止公开分享"
        aria-label="禁止公开分享（受限数据域）"
      >
        <Share2 data-icon="inline-start" />
        禁止分享
      </Button>
    );
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && pending) return;
        if (!next) {
          create.reset();
          revoke.reset();
        }
        setOpen(next);
      }}
    >
      <DialogTrigger render={<Button variant="outline" size="sm" />}>
        <Share2 data-icon="inline-start" />
        分享
      </DialogTrigger>
      <DialogShell title="分享成果" closeDisabled={pending}>
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-0.5">
            <span className="break-all text-sm text-fg">{path}</span>
            <span className="text-xs text-muted-foreground">{formatDateTime(createdAt)}</span>
          </div>
          <p className="text-sm text-muted-foreground">
            链接固定在这个版本，之后更新同一路径不会改变链接内容。持有链接的人可查看和下载此文件。
          </p>
          {shares.isPending ? (
            <LoadingState rows={2} />
          ) : shares.isError ? (
            <ErrorState error={shares.error} onRetry={() => void shares.refetch()} />
          ) : null}
          {items.length > 0 && (
            <ul className="flex flex-col gap-2">
              {items.map((share) => {
                const revoked = share.revokedAt !== null;
                const url = `${window.location.origin}${share.urlPath}`;
                const ver = formatDateTime(share.createdAt);
                return (
                  <li key={share.id} className="flex flex-col gap-1.5 rounded-item border px-3 py-2">
                    <div className="flex min-w-0 items-start gap-2">
                      <code className="min-w-0 flex-1 break-all text-xs text-muted-foreground">{url}</code>
                      <StatusBadge tone={revoked ? 'outline' : 'success'}>{revoked ? '已撤销' : '有效'}</StatusBadge>
                    </div>
                    {!revoked && (
                      <div className="flex justify-end gap-2">
                        <CopyButton
                          value={url}
                          label={`复制 ${ver} 的链接`}
                          onCopied={() => toastSuccess('链接已复制')}
                        />
                        <Button
                          variant="destructive"
                          size="sm"
                          aria-label={`撤销 ${ver} 的链接`}
                          data-agent-confirm={`撤销 ${ver} 的公开分享链接，撤销后链接立即失效`}
                          disabled={pending}
                          onClick={() => revoke.mutate(share.id)}
                        >
                          撤销
                        </Button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {!shares.isPending && active.length === 0 && (
            <div className="flex flex-col gap-2 rounded-item border border-dashed px-3 py-3">
              <Button
                size="sm"
                className="self-start"
                disabled={create.isPending}
                aria-busy={create.isPending}
                onClick={createAndCopy}
              >
                {create.isPending ? '正在创建…' : '创建并复制分享链接'}
              </Button>
            </div>
          )}
          {create.isError && <ErrorState error={create.error} />}
          {revoke.isError && <ErrorState error={revoke.error} />}
        </div>
      </DialogShell>
    </Dialog>
  );
}
