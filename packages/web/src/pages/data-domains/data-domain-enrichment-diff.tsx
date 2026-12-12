import { useQuery } from '@tanstack/react-query';
import { FileDiff } from 'lucide-react';
import type { RefObject } from 'react';

import { DetailInspector } from '../../components/detail-inspector.js';
import { EmptyState } from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { Skeleton } from '../../components/ui/skeleton.js';
import { can } from '../../lib/access.js';
import { shortId } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { AsyncGate, PRE_CLS } from './data-domain-shared.js';

const CHANGE_META = { added: ['新增', 'success'], modified: ['修改', 'default'], removed: ['删除', 'danger'] } as const;

const CodePane = ({ label, code, bold }: { label?: string; code: string; bold?: boolean }) => (
  <div className="min-w-0">
    {label && <p className={`mb-1 text-xs ${bold ? 'font-medium text-fg' : 'text-muted-foreground'}`}>{label}</p>}
    <pre className={PRE_CLS}>{code}</pre>
  </div>
);

function FileDiffBody(p: {
  status: 'added' | 'modified' | 'removed';
  before: string | undefined;
  after: string | undefined;
  srcPending: boolean;
  srcError: boolean;
}) {
  if (p.status === 'added') return p.after !== undefined ? <CodePane code={p.after} /> : null;
  if (p.srcPending) return <Skeleton className={p.status === 'removed' ? 'h-16 w-full' : 'h-24 w-full'} />;
  if (p.status === 'removed')
    return p.srcError ? (
      <p className="text-xs text-muted-foreground">源版本加载失败，无法显示删除前内容。</p>
    ) : (
      <CodePane label="变更前（已删除）" code={p.before ?? '（空）'} />
    );
  if (p.srcError || p.before === undefined)
    return (
      <div className="flex flex-col gap-1">
        {p.srcError && <p className="text-xs text-muted-foreground">源版本加载失败，仅显示变更后内容。</p>}
        {p.after !== undefined && <CodePane code={p.after} />}
      </div>
    );
  return (
    <div className="grid min-w-0 gap-3 lg:grid-cols-2">
      <CodePane label="变更前" code={p.before} />
      <CodePane label="变更后" code={p.after ?? ''} bold />
    </div>
  );
}

export function ProposalDiffInspector(p: {
  domainId: string;
  proposalId: string | null;
  canBuild: boolean;
  triggerRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  onPendingChange?: (pending: boolean) => void;
}) {
  const detail = Q.useDataDomainEnrichmentProposal(p.domainId, p.proposalId ?? '', p.proposalId !== null);
  const sourceVer = Q.useDataDomainVersion(p.domainId, detail.data?.sourceVersionId ?? '');
  const kbList = Q.useKnowledgeBases(
    can(useQuery(Q.meQuery).data, 'knowledge.read') && (detail.data?.knowledgeBaseIds.length ?? 0) > 0,
  );
  const decide = Q.useDecideDataDomainEnrichmentProposal();
  const kbNames = new Map((kbList.data ?? []).map((b) => [b.id, b.name]));

  const decideProposal = (decision: 'approve' | 'reject') => {
    if (!p.proposalId) return;
    p.onPendingChange?.(true);
    decide.mutate(
      { id: p.domainId, proposalId: p.proposalId, decision },
      {
        onSuccess: (res) => {
          p.onClose();
          const msg =
            decision === 'reject' ? '已拒绝' : res.version ? `已批准，已创建版本 ${shortId(res.version.id)}` : '已批准';
          toastSuccess(msg);
        },
        onError: toastError,
        onSettled: () => p.onPendingChange?.(false),
      },
    );
  };

  const footer =
    detail.data?.status === 'ready' && p.canBuild ? (
      <div className="flex justify-end gap-2">
        {(['reject', 'approve'] as const).map((d) => {
          const busy = decide.isPending && decide.variables?.decision === d;
          return (
            <Button
              key={d}
              variant={d === 'reject' ? 'outline' : 'default'}
              disabled={decide.isPending}
              aria-busy={busy}
              onClick={() => decideProposal(d)}
            >
              {busy ? '处理中…' : d === 'reject' ? '拒绝' : '批准'}
            </Button>
          );
        })}
      </div>
    ) : undefined;

  return (
    <DetailInspector
      item={p.proposalId}
      onClose={p.onClose}
      triggerRef={p.triggerRef}
      size="lg"
      closeDisabled={decide.isPending}
      title={(pid) => `提案差异 · ${shortId(pid)}`}
      footer={footer}
    >
      {() => (
        <AsyncGate q={detail}>
          {(d) => (
            <div className="flex min-w-0 flex-col gap-4">
              <div className="flex flex-col gap-1.5 text-xs">
                <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
                  <span>
                    源版本 <code className="font-mono text-fg">{shortId(d.sourceVersionId)}</code>
                  </span>
                  {d.knowledgeBaseIds.length > 0 && (
                    <span className="inline-flex flex-wrap items-center gap-1">
                      <span>· 参考知识库：</span>
                      {d.knowledgeBaseIds.map((kbId) => (
                        <Badge key={kbId} variant="secondary">
                          {kbNames.get(kbId) ?? shortId(kbId)}
                        </Badge>
                      ))}
                    </span>
                  )}
                </div>
                <div className="rounded-item bg-sunken p-2.5 text-sm text-fg">
                  <span className="mr-1.5 text-xs font-medium text-muted-foreground">生成指令</span>
                  <span className="whitespace-pre-wrap break-words">{d.instruction}</span>
                </div>
                {d.summary && <p className="text-sm text-fg">{d.summary}</p>}
              </div>

              {d.changedFiles.length === 0 ? (
                <EmptyState
                  variant="idle"
                  scale="inline"
                  icon={<FileDiff aria-hidden="true" />}
                  title="本次提案无文件变更"
                />
              ) : (
                d.changedFiles.map(({ path, status }) => {
                  const [lbl, tone] = CHANGE_META[status];
                  return (
                    <div key={path} className="flex min-w-0 flex-col gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <code className="min-w-0 break-all font-mono text-xs text-fg">{path}</code>
                        <StatusBadge tone={tone}>{lbl}</StatusBadge>
                      </div>
                      <FileDiffBody
                        status={status}
                        before={sourceVer.data?.projectFiles[path]}
                        after={d.projectFiles[path]}
                        srcPending={sourceVer.isPending}
                        srcError={sourceVer.isError}
                      />
                    </div>
                  );
                })
              )}
            </div>
          )}
        </AsyncGate>
      )}
    </DetailInspector>
  );
}
