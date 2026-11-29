import { dataDomainEnrichInputSchema } from '@agentport/shared';
import {
  CircleAlert,
  CircleCheck,
  Eye,
  FileDiff,
  LoaderCircle,
  Sparkles,
  XCircle,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useController } from 'react-hook-form';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { FormDialog, FormField, SelectInput } from '../../components/form-fields.js';
import {
  ListStateBoundary,
  MappedStatusBadge,
  type StatusMapEntry,
  type StatusTone,
} from '../../components/list-scaffold.js';
import { EmptyState } from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import { Textarea } from '../../components/ui/textarea.js';
import type { DataDomainEnrichmentProposal, DataDomainVersion } from '../../lib/api.js';
import { useFormBlocker } from '../../lib/form.js';
import { formatRelative, shortId } from '../../lib/format.js';
import {
  useDataDomainEnrichmentProposal,
  useDataDomainEnrichmentProposals,
  useDecideDataDomainEnrichmentProposal,
  useEnrichDataDomain,
} from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

type ProposalStatus = DataDomainEnrichmentProposal['status'];

const proposalStatusMeta: Record<
  ProposalStatus,
  { label: string; tone: StatusTone; icon: typeof CircleCheck; spin?: boolean }
> = {
  generating: { label: '生成中', tone: 'brand', icon: LoaderCircle, spin: true },
  ready: { label: '待审核', tone: 'default', icon: CircleCheck },
  approved: { label: '已批准', tone: 'success', icon: CircleCheck },
  rejected: { label: '已拒绝', tone: 'outline', icon: XCircle },
  failed: { label: '失败', tone: 'danger', icon: CircleAlert },
};

const changeStatusMap: Record<'added' | 'modified' | 'removed', StatusMapEntry> = {
  added: { label: '新增', tone: 'success' },
  modified: { label: '修改', tone: 'default' },
  removed: { label: '删除', tone: 'danger' },
};

function ProposalStatusBadge({ status }: { status: ProposalStatus }) {
  const meta = proposalStatusMeta[status];
  const Icon = meta.icon;
  return (
    <StatusBadge tone={meta.tone}>
      <Icon className={meta.spin ? 'animate-spin' : undefined} aria-hidden="true" />
      {meta.label}
    </StatusBadge>
  );
}

export function DataDomainEnrichment({
  dataDomainId,
  readyVersions,
  canBuild,
}: {
  dataDomainId: string;
  readyVersions: DataDomainVersion[];
  canBuild: boolean;
}) {
  const proposals = useDataDomainEnrichmentProposals(dataDomainId);
  const enrich = useEnrichDataDomain();
  const decide = useDecideDataDomainEnrichmentProposal();
  const [viewing, setViewing] = useState<string | null>(null);
  const viewTriggerRef = useRef<HTMLElement | null>(null);
  const detail = useDataDomainEnrichmentProposal(dataDomainId, viewing ?? '', viewing !== null);
  const orderedVersions = useMemo(
    () =>
      [...readyVersions].sort(
        (left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt),
      ),
    [readyVersions],
  );
  const form = useZodForm(dataDomainEnrichInputSchema, {
    defaultValues: { sourceVersionId: orderedVersions[0]?.id ?? '', instruction: '' },
  });
  const { control, register, handleSubmit, reset, watch, formState } = form;
  const { errors } = formState;
  const { field: sourceVersionField } = useController({ control, name: 'sourceVersionId' });
  const sourceVersionId = sourceVersionField.value;
  const instruction = watch('instruction');
  const noReadyVersions = orderedVersions.length === 0;
  const pending = enrich.isPending;
  const blockerPending = pending || decide.isPending;
  const blocker = useFormBlocker(formState.isDirty, blockerPending, { ignoreSamePath: true });

  useEffect(() => {
    if (orderedVersions.length === 0) return;
    if (orderedVersions.some((version) => version.id === sourceVersionId)) return;
    reset(
      { sourceVersionId: orderedVersions[0]?.id ?? '', instruction: '' },
      { keepDirty: formState.isDirty, keepDirtyValues: true, keepErrors: true },
    );
  }, [orderedVersions, sourceVersionId, reset, formState.isDirty]);

  const submit = handleSubmit(async (values) => {
    try {
      await enrich.mutateAsync({ id: dataDomainId, input: values });
      toastSuccess('已提交生成提案');
      reset({ sourceVersionId: values.sourceVersionId, instruction: '' });
    } catch (error) {
      toastError(error);
    }
  });

  const decideProposal = (decision: 'approve' | 'reject'): void => {
    if (viewing === null) return;
    decide.mutate(
      { id: dataDomainId, proposalId: viewing, decision },
      {
        onSuccess: (result) => {
          setViewing(null);
          toastSuccess(
            decision === 'approve'
              ? result.version
                ? `已批准，已创建版本 ${shortId(result.version.id)}`
                : '已批准'
              : '已拒绝',
          );
        },
        onError: toastError,
      },
    );
  };

  const versionOptions = orderedVersions.map((version) => ({
    value: version.id,
    label: `${shortId(version.id)} · ${formatRelative(version.createdAt)}`,
  }));
  const showDecision = detail.data?.status === 'ready' && canBuild;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {canBuild ? (
        <form className="flex min-w-0 flex-col gap-4" onSubmit={submit}>
          <FormField
            label="源版本"
            htmlFor="data-domain-enrich-source"
            disabled={pending}
            description={noReadyVersions ? '需先有就绪版本才能生成提案。' : undefined}
            error={errors.sourceVersionId?.message}
            errorId="data-domain-enrich-source-error"
          >
            <SelectInput
              id="data-domain-enrich-source"
              value={sourceVersionId}
              onValueChange={sourceVersionField.onChange}
              options={versionOptions}
              placeholder="选择就绪版本"
              disabled={pending || noReadyVersions}
              triggerRef={sourceVersionField.ref}
              onBlur={sourceVersionField.onBlur}
              aria-invalid={Boolean(errors.sourceVersionId)}
              aria-describedby={
                errors.sourceVersionId ? 'data-domain-enrich-source-error' : undefined
              }
            />
          </FormField>
          <FormField
            label="生成指令"
            htmlFor="data-domain-enrich-instruction"
            disabled={pending}
            error={errors.instruction?.message}
            errorId="data-domain-enrich-instruction-error"
          >
            <Textarea
              id="data-domain-enrich-instruction"
              rows={3}
              maxLength={4000}
              disabled={pending}
              placeholder="例如：补充模型的业务含义、常用指标口径与示例查询"
              aria-invalid={Boolean(errors.instruction)}
              aria-describedby={
                errors.instruction ? 'data-domain-enrich-instruction-error' : undefined
              }
              {...register('instruction')}
            />
          </FormField>
          <div className="flex items-center gap-2">
            <Button
              type="submit"
              disabled={pending || noReadyVersions || instruction.trim() === ''}
              aria-busy={pending}
            >
              <Sparkles data-icon="inline-start" />
              {pending ? '提交中…' : '生成提案'}
            </Button>
          </div>
        </form>
      ) : null}

      <ListStateBoundary
        isLoading={proposals.isPending}
        error={proposals.error}
        onRetry={() => void proposals.refetch()}
        loadingRows={3}
        isEmpty={(proposals.data?.length ?? 0) === 0}
        empty={{
          icon: <Sparkles aria-hidden="true" />,
          title: '还没有语义补全提案',
          description: '选择就绪版本并输入生成指令后，系统会生成可审核的语义变更提案。',
        }}
      >
        <ul aria-label="语义补全提案" className="border-t">
          {(proposals.data ?? []).map((proposal) => (
            <li
              key={proposal.id}
              className="flex flex-wrap items-start gap-x-4 gap-y-2 border-b py-2.5 last:border-b-0"
            >
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <ProposalStatusBadge status={proposal.status} />
                  <span className="min-w-0 break-words text-sm text-fg">
                    {proposal.summary || '—'}
                  </span>
                </div>
                {proposal.status === 'failed' && proposal.error ? (
                  <p className="min-w-0 break-words text-sm text-danger">{proposal.error}</p>
                ) : null}
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  <code className="font-mono">{shortId(proposal.sourceVersionId)}</code>
                  <span>{formatRelative(proposal.createdAt)}</span>
                </div>
              </div>
              {proposal.status === 'ready' ? (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={(event) => {
                    viewTriggerRef.current = event.currentTarget;
                    setViewing(proposal.id);
                  }}
                >
                  <Eye data-icon="inline-start" /> 查看差异
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      </ListStateBoundary>

      {viewing ? (
        <FormDialog
          open
          onClose={() => setViewing(null)}
          title={`提案差异 · ${shortId(viewing)}`}
          isSubmitting={decide.isPending}
          finalFocus={() => (viewTriggerRef.current?.isConnected ? viewTriggerRef.current : null)}
          className="max-w-3xl sm:max-w-3xl"
          footer={
            showDecision ? (
              <div className="flex justify-end gap-2">
                <Button
                  variant="outline"
                  disabled={decide.isPending}
                  aria-busy={decide.isPending && decide.variables?.decision === 'reject'}
                  onClick={() => decideProposal('reject')}
                >
                  {decide.isPending && decide.variables?.decision === 'reject' ? '处理中…' : '拒绝'}
                </Button>
                <Button
                  disabled={decide.isPending}
                  aria-busy={decide.isPending && decide.variables?.decision === 'approve'}
                  onClick={() => decideProposal('approve')}
                >
                  {decide.isPending && decide.variables?.decision === 'approve'
                    ? '处理中…'
                    : '批准'}
                </Button>
              </div>
            ) : null
          }
        >
          <ListStateBoundary
            isLoading={detail.isPending}
            error={detail.error}
            onRetry={() => void detail.refetch()}
            loadingRows={3}
            isEmpty={!detail.data}
          >
            {detail.data ? (
              <div className="flex min-w-0 flex-col gap-4">
                <div className="flex flex-col gap-1 text-xs text-muted-foreground">
                  <span>
                    源版本 <code className="font-mono">{shortId(detail.data.sourceVersionId)}</code>
                  </span>
                </div>
                {detail.data.changedFiles.length === 0 ? (
                  <EmptyState
                    variant="idle"
                    scale="inline"
                    icon={<FileDiff aria-hidden="true" />}
                    title="本次提案无文件变更"
                  />
                ) : (
                  <div className="flex min-w-0 flex-col gap-4">
                    {detail.data.changedFiles.map((change) => {
                      const content = detail.data?.projectFiles[change.path];
                      return (
                        <div key={change.path} className="flex min-w-0 flex-col gap-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <code className="min-w-0 break-all font-mono text-xs text-fg">
                              {change.path}
                            </code>
                            <MappedStatusBadge value={change.status} map={changeStatusMap} />
                          </div>
                          {change.status !== 'removed' && content !== undefined ? (
                            <pre className="max-h-72 max-w-full overflow-y-auto overscroll-contain rounded-lg bg-chip p-3 font-mono text-xs leading-5 break-words whitespace-pre-wrap text-fg">
                              {content}
                            </pre>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : null}
          </ListStateBoundary>
        </FormDialog>
      ) : null}

      <ConfirmDialog
        open={blocker.status === 'blocked'}
        onClose={() => blocker.reset?.()}
        title="放弃未保存的更改？"
        description={
          blockerPending ? '正在提交，请等待请求完成。' : '离开后已填写的生成指令会丢失。'
        }
        confirmLabel="放弃并离开"
        confirmDisabled={blockerPending}
        onConfirm={async () => blocker.proceed()}
      />
    </div>
  );
}
