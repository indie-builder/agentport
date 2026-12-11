import { useQuery } from '@tanstack/react-query';
import * as L from 'lucide-react';
import type { ReactNode, RefObject } from 'react';

import { DetailInspector } from '../../components/detail-inspector.js';
import * as St from '../../components/states.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { Skeleton } from '../../components/ui/skeleton.js';
import { can } from '../../lib/access.js';
import { shortId as sId } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { PRE_CLS, sb } from './data-domain-shared.js';

const CHANGE_META = {
  added: ['新增', 'success'],
  modified: ['修改', 'default'],
  removed: ['删除', 'danger'],
} as const;

export function ProposalDiffInspector(p: {
  domainId: string;
  proposalId: string | null;
  canBuild: boolean;
  triggerRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  onPendingChange?: (pending: boolean) => void;
}) {
  const me = useQuery(Q.meQuery);
  const canReadKb = can(me.data, 'knowledge.read');
  const detail = Q.useDataDomainEnrichmentProposal(p.domainId, p.proposalId ?? '', p.proposalId !== null);
  const sourceVer = Q.useDataDomainVersion(p.domainId, detail.data?.sourceVersionId ?? '');
  const kbList = Q.useKnowledgeBases(canReadKb && (detail.data?.knowledgeBaseIds.length ?? 0) > 0);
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
          toastSuccess(
            decision === 'approve' ? (res.version ? `已批准，已创建版本 ${sId(res.version.id)}` : '已批准') : '已拒绝',
          );
        },
        onError: toastError,
        onSettled: () => p.onPendingChange?.(false),
      },
    );
  };

  return (
    <DetailInspector
      item={p.proposalId}
      onClose={p.onClose}
      triggerRef={p.triggerRef}
      size="lg"
      closeDisabled={decide.isPending}
      title={(pid) => `提案差异 · ${sId(pid)}`}
      footer={
        detail.data?.status === 'ready' && p.canBuild ? (
          <div className="flex justify-end gap-2">
            {(['reject', 'approve'] as const).map((d) => (
              <Button
                key={d}
                variant={d === 'reject' ? 'outline' : 'default'}
                disabled={decide.isPending}
                aria-busy={decide.isPending && decide.variables?.decision === d}
                onClick={() => decideProposal(d)}
              >
                {decide.isPending && decide.variables?.decision === d ? '处理中…' : d === 'reject' ? '拒绝' : '批准'}
              </Button>
            ))}
          </div>
        ) : undefined
      }
    >
      {() => (
        <>
          {detail.isPending && <St.LoadingState rows={3} />}
          {detail.isError && <St.ErrorState error={detail.error} onRetry={() => void detail.refetch()} />}
          {detail.data && (
            <div className="flex min-w-0 flex-col gap-4">
              <div className="flex flex-col gap-1.5 text-xs">
                <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
                  <span>
                    源版本 <code className="font-mono text-fg">{sId(detail.data.sourceVersionId)}</code>
                  </span>
                  {detail.data.knowledgeBaseIds.length > 0 && (
                    <span className="inline-flex flex-wrap items-center gap-1">
                      <span>· 参考知识库：</span>
                      {detail.data.knowledgeBaseIds.map((kbId) => (
                        <Badge key={kbId} variant="secondary">
                          {kbNames.get(kbId) ?? sId(kbId)}
                        </Badge>
                      ))}
                    </span>
                  )}
                </div>
                <div className="rounded-item bg-sunken p-2.5 text-sm text-fg">
                  <span className="mr-1.5 text-xs font-medium text-muted-foreground">生成指令</span>
                  <span className="whitespace-pre-wrap break-words">{detail.data.instruction}</span>
                </div>
                {detail.data.summary && <p className="text-sm text-fg">{detail.data.summary}</p>}
              </div>

              {detail.data.changedFiles.length === 0 ? (
                <St.EmptyState
                  variant="idle"
                  scale="inline"
                  icon={<L.FileDiff aria-hidden="true" />}
                  title="本次提案无文件变更"
                />
              ) : (
                detail.data.changedFiles.map((c) => {
                  const [lbl, tone] = CHANGE_META[c.status];
                  const before = sourceVer.data?.projectFiles[c.path];
                  const after = detail.data.projectFiles[c.path];
                  let body: ReactNode = null;
                  if (c.status === 'added') {
                    body = after !== undefined ? <pre className={PRE_CLS}>{after}</pre> : null;
                  } else if (c.status === 'removed') {
                    body = sourceVer.isPending ? (
                      <Skeleton className="h-16 w-full" />
                    ) : sourceVer.isError ? (
                      <p className="text-xs text-muted-foreground">源版本加载失败，无法显示删除前内容。</p>
                    ) : (
                      <div>
                        <p className="mb-1 text-xs text-muted-foreground">变更前（已删除）</p>
                        <pre className={PRE_CLS}>{before ?? '（空）'}</pre>
                      </div>
                    );
                  } else if (sourceVer.isPending) {
                    body = <Skeleton className="h-24 w-full" />;
                  } else if (sourceVer.isError || before === undefined) {
                    body = (
                      <div className="flex flex-col gap-1">
                        {sourceVer.isError && (
                          <p className="text-xs text-muted-foreground">源版本加载失败，仅显示变更后内容。</p>
                        )}
                        {after !== undefined && <pre className={PRE_CLS}>{after}</pre>}
                      </div>
                    );
                  } else {
                    body = (
                      <div className="grid min-w-0 gap-3 lg:grid-cols-2">
                        <div className="min-w-0">
                          <p className="mb-1 text-xs text-muted-foreground">变更前</p>
                          <pre className={PRE_CLS}>{before}</pre>
                        </div>
                        <div className="min-w-0">
                          <p className="mb-1 text-xs font-medium text-fg">变更后</p>
                          <pre className={PRE_CLS}>{after ?? ''}</pre>
                        </div>
                      </div>
                    );
                  }
                  return (
                    <div key={c.path} className="flex min-w-0 flex-col gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <code className="min-w-0 break-all font-mono text-xs text-fg">{c.path}</code>
                        {sb(tone, lbl)}
                      </div>
                      {body}
                    </div>
                  );
                })
              )}
            </div>
          )}
        </>
      )}
    </DetailInspector>
  );
}
