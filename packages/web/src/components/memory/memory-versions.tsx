import type { MemoryChange } from '@agentport/shared';
import type { UseQueryResult } from '@tanstack/react-query';
import { History, RotateCcw } from 'lucide-react';
import { useState } from 'react';
import { errorMessage } from '../../lib/api.js';
import { formatDateTime } from '../../lib/format.js';
import { CodeBlock } from '../code-block.js';
import { ConfirmDialog } from '../confirm-dialog.js';
import { DialogShell } from '../dialog-shell.js';
import { EmptyState, ErrorState, LoadingState } from '../states.js';
import { Button } from '../ui/button.js';
import { Dialog } from '../ui/dialog.js';

function changeMeta(c: MemoryChange, name?: string, personal = false) {
  const same = !name || c.target.kind !== 'agent_memory' || c.target.name === name;
  const content = same ? c.after.content : (c.after.index?.content ?? null);
  const s = content ?? '';
  let preview = s.trim().split('\n')[0] ?? '';
  if (!same) {
    const prev = new Set((c.before.index?.content ?? '').split('\n'));
    preview = (s.split('\n').find((l) => l.trim() && !prev.has(l)) ?? preview).trim();
  }
  const idxDiff = (c.before.index?.content ?? null) !== (c.after.index?.content ?? null);
  const ts = formatDateTime(c.createdAt);
  let desc = `将撤销 ${ts} 的这次保存，恢复到它保存前的内容。`;
  let files = [{ key: 't', label: '变更后内容', content: c.after.content }];
  if (!personal && c.target.kind === 'agent_memory') {
    const n = c.target.name;
    const idx = idxDiff ? '，并恢复此前的 MEMORY.md 索引' : '';
    const act =
      c.before.content === null && c.after.content !== null
        ? n === 'MEMORY.md'
          ? '删除新建的 MEMORY.md。'
          : `删除新建的主题「${n}」${idx}。`
        : `恢复「${n}」此前的正文${idx}。`;
    desc = `将撤销 ${ts} 的这次变更：${act}`;
    files = [
      {
        key: n,
        label: n === 'MEMORY.md' ? 'MEMORY.md' : `主题「${n}」正文`,
        content: c.after.content,
      },
    ];
    if (n !== 'MEMORY.md' && idxDiff)
      files.push({
        key: 'MEMORY.md',
        label: 'MEMORY.md 索引',
        content: c.after.index?.content ?? null,
      });
  } else if (!personal) {
    desc = `将撤销 ${ts} 的这次变更：恢复此前的保存内容。`;
  }
  return { ts, content: content ?? '', preview: preview || '空内容', desc, files };
}

export function MemoryVersionList(p: {
  versions: UseQueryResult<{ items: MemoryChange[]; nextCursor: string | null }>;
  name?: string;
  personal?: boolean;
  canWrite: boolean;
  dirty: boolean;
  pending: boolean;
  emptyTitle: string;
  onRollback: (change: MemoryChange) => Promise<void>;
  onReload?: () => void;
}) {
  const personal = p.personal ?? false;
  const [viewing, setViewing] = useState<MemoryChange | null>(null);
  const [target, setTarget] = useState<MemoryChange | null>(null);
  const [error, setError] = useState<string | null>(null);
  const items = p.versions.data?.items;
  const rbTitle = !p.canWrite
    ? '没有修改个人记忆的权限'
    : p.dirty
      ? '先保存或放弃当前草稿再回滚'
      : undefined;

  return (
    <>
      {p.versions.isPending && <LoadingState rows={3} />}
      {p.versions.isError && (
        <ErrorState error={p.versions.error} onRetry={() => void p.versions.refetch()} />
      )}
      {items?.length === 0 && (
        <EmptyState
          variant="idle"
          scale="inline"
          icon={<History className="size-4" aria-hidden="true" />}
          title={p.emptyTitle}
        />
      )}
      {items && items.length > 0 && (
        <ul className="divide-y border-y">
          {items.map((c) => {
            const m = changeMeta(c, p.name, personal);
            return (
              <li key={c.id} className="flex items-start gap-2 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="text-sm text-fg">{m.ts}</div>
                  <div className="truncate text-xs text-muted-foreground" title={m.content}>
                    {m.preview}
                  </div>
                  {c.reversesChangeId && (
                    <div className="text-2xs text-muted-foreground">回滚记录</div>
                  )}
                </div>
                {!personal && (
                  <Button variant="outline" size="sm" onClick={() => setViewing(c)}>
                    查看
                  </Button>
                )}
                {(personal || p.canWrite) && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={p.pending || p.dirty || !p.canWrite}
                    aria-describedby={!personal && p.dirty ? 'memory-rollback-blocked' : undefined}
                    title={rbTitle}
                    aria-label={`回滚 ${m.ts} 的${personal ? '保存' : '变更'}`}
                    onClick={() => {
                      setError(null);
                      setTarget(c);
                    }}
                  >
                    <RotateCcw data-icon="inline-start" aria-hidden="true" />
                    回滚
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {error && (
        <div role="alert" className="text-sm text-danger">
          {error}
          {p.onReload && (
            <Button variant="link" size="sm" onClick={p.onReload}>
              重新加载
            </Button>
          )}
        </div>
      )}
      {!personal && (
        <Dialog open={viewing !== null} onOpenChange={(o) => !o && setViewing(null)}>
          <DialogShell title={`${p.name ?? ''} 版本`} className="max-w-2xl">
            {viewing && (
              <div className="flex flex-col gap-3">
                <p className="text-sm text-muted-foreground">{formatDateTime(viewing.createdAt)}</p>
                {changeMeta(viewing, p.name).files.map((f) => (
                  <div key={f.key} className="flex min-w-0 flex-col gap-1.5">
                    <h3 className="text-sm font-medium text-fg">{f.label}</h3>
                    <CodeBlock
                      code={f.content ?? ''}
                      maxHeight="24rem"
                      copyable={false}
                      className="min-w-0"
                    />
                  </div>
                ))}
              </div>
            )}
            <div className="mt-4 flex justify-end">
              <Button variant="outline" onClick={() => setViewing(null)}>
                关闭
              </Button>
            </div>
          </DialogShell>
        </Dialog>
      )}
      <ConfirmDialog
        open={target !== null}
        onClose={() => setTarget(null)}
        confirmLabel="回滚"
        confirmDisabled={p.pending || p.dirty}
        title={personal ? '回滚这次保存？' : '回滚这次变更？'}
        description={target ? changeMeta(target, p.name, personal).desc : ''}
        onConfirm={async () => {
          if (!target) return;
          try {
            await p.onRollback(target);
            setError(null);
          } catch (e) {
            setError(errorMessage(e));
          }
        }}
      />
    </>
  );
}
