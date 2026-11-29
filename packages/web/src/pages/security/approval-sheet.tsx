import type { PolicyApproval } from '@agentport/shared';
import { type ComponentProps, useState } from 'react';
import { CopyButton } from '../../components/copy-button.js';
import { FormField } from '../../components/form-fields.js';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import { MappedStatusBadge } from '../../components/list-scaffold.js';
import { Button } from '../../components/ui/button.js';
import { Textarea } from '../../components/ui/textarea.js';
import { errorMessage } from '../../lib/api.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
import { formatDateTime } from '../../lib/format.js';
import { useDecideSecurityApproval } from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { CopyableCodeRow, RunLinkRow, SecurityDetailRows } from './detail-rows.js';
import { APPROVAL_STATUS_MAP, SOURCE_LABEL } from './shared.js';

export function ApprovalInspectorSheet({
  approval,
  canManage,
  backTo,
  finalFocus,
  onClosed,
}: {
  approval: PolicyApproval;
  canManage: boolean;
  backTo: string;
  finalFocus: ComponentProps<typeof InspectorSheet>['finalFocus'];
  onClosed: () => void;
}) {
  const sheet = useDialogClose(onClosed);
  const decide = useDecideSecurityApproval();
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const pending = decide.isPending;
  const actionable = canManage && approval.status === 'pending';

  const submit = async (decision: 'approve' | 'reject'): Promise<void> => {
    if (pending) return;
    setError(null);
    try {
      await decide.mutateAsync({
        id: approval.id,
        input: { decision, ...(note.trim() ? { note: note.trim() } : {}) },
      });
      toastSuccess(decision === 'approve' ? '已批准' : '已拒绝');
      sheet.close();
    } catch (cause) {
      setError(errorMessage(cause));
    }
  };

  return (
    <InspectorSheet
      open={sheet.open}
      onOpenChange={(next) => {
        if (!next && !pending) sheet.close();
      }}
      onOpenChangeComplete={sheet.onOpenChangeComplete}
      size="md"
      title={approval.policyName}
      eyebrow={<MappedStatusBadge value={approval.status} map={APPROVAL_STATUS_MAP} />}
      description={`v${approval.policyVersion} · 请求于 ${formatDateTime(approval.requestedAt)}`}
      closeDisabled={pending}
      finalFocus={finalFocus}
      footer={
        actionable ? (
          <div className="flex items-center justify-end gap-2">
            <Button variant="outline" size="sm" disabled={pending} onClick={sheet.close}>
              关闭
            </Button>
            <Button
              variant="destructive"
              size="sm"
              disabled={pending}
              aria-busy={pending}
              data-agent-confirm="拒绝这条外发审批请求"
              onClick={() => void submit('reject')}
            >
              拒绝
            </Button>
            <Button
              size="sm"
              disabled={pending}
              aria-busy={pending}
              data-agent-confirm="批准这条外发审批请求"
              onClick={() => void submit('approve')}
            >
              批准
            </Button>
          </div>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-6">
        <section className="flex flex-col gap-3">
          <h2 className="text-sm font-medium text-fg">请求上下文</h2>
          <SecurityDetailRows
            rows={[
              {
                label: '审批 ID',
                value: <CopyableCodeRow value={approval.id} label="复制审批 ID" />,
              },
              {
                label: '命中策略',
                value: (
                  <>
                    {approval.policyName}{' '}
                    <span className="font-mono text-muted-foreground">
                      v{approval.policyVersion}
                    </span>
                  </>
                ),
              },
              {
                label: '来源',
                value: (
                  <>
                    {SOURCE_LABEL[approval.sourceKind]}
                    <span className="ml-2 font-mono text-muted-foreground">
                      {approval.sourceId}
                    </span>
                  </>
                ),
              },
              {
                label: '目标',
                value: approval.destination ?? <span className="text-muted-foreground">—</span>,
              },
              { label: '申请人', value: <span className="font-mono">{approval.requestedBy}</span> },
              {
                label: '请求时间',
                value: (
                  <span className="font-mono tabular-nums">
                    {formatDateTime(approval.requestedAt)}
                  </span>
                ),
              },
              {
                label: '到期时间',
                value: (
                  <span className="font-mono tabular-nums">
                    {formatDateTime(approval.expiresAt)}
                  </span>
                ),
              },
              {
                label: '关联运行',
                value: approval.runId ? (
                  <RunLinkRow runId={approval.runId} backTo={backTo} />
                ) : (
                  <span className="text-muted-foreground">—</span>
                ),
              },
              approval.channelId
                ? {
                    label: '关联频道',
                    value: <span className="font-mono">{approval.channelId}</span>,
                  }
                : null,
              approval.consumedAt
                ? {
                    label: '消费时间',
                    value: (
                      <span className="font-mono tabular-nums">
                        {formatDateTime(approval.consumedAt)}
                      </span>
                    ),
                  }
                : null,
            ]}
          />
        </section>

        <section className="flex flex-col gap-2 border-t border-line pt-5">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-medium text-fg">载荷哈希</h2>
            <CopyButton
              value={approval.payloadHash}
              label="复制载荷哈希"
              className="-my-1 -mr-1.5 shrink-0"
            />
          </div>
          <pre className="overflow-x-auto rounded-item border border-code-line bg-code p-3 font-mono text-xs leading-5 whitespace-pre-wrap text-fg [overflow-wrap:anywhere]">
            {approval.payloadHash}
          </pre>
        </section>

        {approval.decidedBy || approval.decidedAt || approval.note ? (
          <section className="flex flex-col gap-3 border-t border-line pt-5">
            <h2 className="text-sm font-medium text-fg">决策记录</h2>
            <SecurityDetailRows
              rows={[
                approval.decidedBy
                  ? {
                      label: '决策人',
                      value: <span className="font-mono">{approval.decidedBy}</span>,
                    }
                  : null,
                approval.decidedAt
                  ? {
                      label: '决策时间',
                      value: (
                        <span className="font-mono tabular-nums">
                          {formatDateTime(approval.decidedAt)}
                        </span>
                      ),
                    }
                  : null,
                approval.note ? { label: '审批说明', value: approval.note } : null,
              ]}
            />
          </section>
        ) : null}

        {actionable ? (
          <section className="flex flex-col gap-3 border-t border-line pt-5">
            <h2 className="text-sm font-medium text-fg">审批决策</h2>
            <FormField label="备注" htmlFor="approval-note" error={error} disabled={pending}>
              <Textarea
                id="approval-note"
                rows={3}
                maxLength={500}
                placeholder="可选，填写批准或拒绝原因…"
                disabled={pending}
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
            </FormField>
          </section>
        ) : null}
      </div>
    </InspectorSheet>
  );
}
