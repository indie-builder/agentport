import { dataDomainEnrichInputSchema } from '@agentport/shared';
import {
  CircleAlert,
  CircleCheck,
  Database,
  Eye,
  FileDiff,
  LoaderCircle,
  RotateCcw,
  Sparkles,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import { FormDialog, FormField, RhfSelect, RhfTextarea } from '../../components/form-fields.js';
import {
  ActionConfirm,
  ListStateBoundary,
  MappedStatusBadge,
  type StatusMapEntry,
  type StatusTone,
  useActionConfirm,
} from '../../components/list-scaffold.js';
import { PageSection } from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
import { EmptyState } from '../../components/states.js';
import { BuildStatusLabel, StatusBadge } from '../../components/status-badge.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { Field, FieldDescription, FieldError } from '../../components/ui/field.js';
import { FileInput, FileInputTrigger, relativePath } from '../../components/ui/file-input.js';
import { Textarea } from '../../components/ui/textarea.js';
import type { DataDomain, DataDomainEnrichmentProposal, DataDomainVersion } from '../../lib/api.js';
import { errorMessage } from '../../lib/api.js';
import { useFormBlocker } from '../../lib/form.js';
import { formatBytes, formatRelative, shortId } from '../../lib/format.js';
import {
  dataDomainBuildShouldPoll,
  useCreateDataDomainVersion,
  useDataDomainEnrichmentProposal,
  useDataDomainEnrichmentProposals,
  useDataDomainVersion,
  useDecideDataDomainEnrichmentProposal,
  useEnrichDataDomain,
  useGenerateDataDomainMdl,
  usePublishDataDomain,
} from '../../lib/queries.js';
import { col } from '../../lib/table-columns.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

const buildFileAccept = '.json,.yaml,.yml,.txt,.md,.csv,.toml,.sql';
const importFileMaxBytes = 512 * 1024;
const importTotalMaxBytes = 800 * 1024;
const importBodyMaxBytes = 1024 * 1024 - 4 * 1024;

function DataDomainVersionDialog(p: {
  domainId: string;
  versionId: string;
  finalFocus: () => HTMLElement | null;
  onClose: () => void;
}) {
  const selectedVersion = useDataDomainVersion(p.domainId, p.versionId);
  const v = selectedVersion.data;
  return (
    <FormDialog
      open
      onClose={p.onClose}
      title={`版本详情 · ${shortId(p.versionId)}`}
      finalFocus={p.finalFocus}
      className="max-w-3xl sm:max-w-3xl"
      footer={null}
    >
      <ListStateBoundary
        isLoading={selectedVersion.isPending}
        error={selectedVersion.error}
        onRetry={() => void selectedVersion.refetch()}
        loadingRows={3}
        isEmpty={!v}
      >
        {v ? (
          <div className="flex flex-col gap-4">
            <RecordRows
              rows={[
                { label: '状态', value: <BuildStatusLabel status={v.status} /> },
                { label: '版本 ID', value: v.id, mono: true },
                { label: '更新时间', value: formatRelative(v.updatedAt) },
              ]}
            />
            <FormField label="构建日志" htmlFor="data-domain-version-log">
              <Textarea
                id="data-domain-version-log"
                readOnly
                rows={16}
                spellCheck={false}
                value={v.logTail}
                placeholder={
                  dataDomainBuildShouldPoll([v])
                    ? '构建还没有输出日志'
                    : v.status === 'failed'
                      ? '构建失败，没有输出日志'
                      : '没有日志'
                }
                className="min-h-72 font-mono text-xs leading-5"
              />
              {v.logTruncated ? (
                <p className="text-sm text-muted-foreground">日志已截断，仅保留最近部分。</p>
              ) : null}
            </FormField>
          </div>
        ) : null}
      </ListStateBoundary>
    </FormDialog>
  );
}

export function DataDomainVersionsSection(p: {
  domain: DataDomain;
  versions: DataDomainVersion[];
  versionsPending: boolean;
  versionsError: unknown;
  onRetryVersions: () => void;
  selectedVersionId: string | undefined;
  onSelectVersion: (versionId: string | undefined) => void;
  canBuild: boolean;
  canPublish: boolean;
  parentBusy: boolean;
  onBusyChange: (busy: boolean) => void;
}) {
  const publish = usePublishDataDomain();
  const createVersion = useCreateDataDomainVersion();
  const generateMdl = useGenerateDataDomainMdl();
  const [projectFiles, setProjectFiles] = useState<Record<string, string>>({});
  const [importError, setImportError] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [loadedDomainId, setLoadedDomainId] = useState(p.domain.id);
  if (loadedDomainId !== p.domain.id) {
    setLoadedDomainId(p.domain.id);
    setProjectFiles({});
    setImportError(null);
    setReading(false);
  }
  const logTriggerRef = useRef<HTMLElement | null>(null);

  const confirmPublish = useActionConfirm<DataDomainVersion>(async (version) => {
    await publish.mutateAsync({ id: p.domain.id, versionId: version.id });
    toastSuccess('已切换在线版本');
  });

  const building = reading || createVersion.isPending;
  const localBusy = building || generateMdl.isPending || publish.isPending;
  const interacting = p.parentBusy || localBusy;

  useEffect(() => {
    p.onBusyChange(localBusy);
  }, [localBusy, p.onBusyChange]);

  const importBlocker = useFormBlocker(Object.keys(projectFiles).length > 0, building, {
    ignoreSamePath: true,
  });
  const blockerRef = useRef(importBlocker);
  useEffect(() => {
    blockerRef.current = importBlocker;
  }, [importBlocker]);

  const addFiles = async (files: File[]) => {
    if (files.length === 0) return;
    const withPaths = files.map((file) => ({ file, path: relativePath(file) }));
    const roots = new Set(withPaths.map(({ path }) => path.split('/')[0] ?? ''));
    const stripRoot = roots.size === 1 && withPaths.every(({ path }) => path.includes('/'));
    const entries = withPaths.map(({ file, path }) => ({
      file,
      path: stripRoot ? path.slice(path.indexOf('/') + 1) : path,
    }));
    const paths = entries.map((e) => e.path);
    const blocked = entries.find(({ path }) =>
      ['.env', 'profiles.yml'].includes(path.split('/').at(-1) ?? ''),
    );
    if (blocked) return setImportError(`不能导入 ${blocked.path}：凭据文件请留在本地`);
    const duplicate = paths.find(
      (path, i) => paths.indexOf(path) !== i || Object.hasOwn(projectFiles, path),
    );
    if (duplicate) return setImportError(`文件重名：${duplicate}，请重命名后再导入`);
    const oversized = entries.find(({ file }) => file.size > importFileMaxBytes);
    if (oversized)
      return setImportError(`${oversized.path} 超过单文件 ${formatBytes(importFileMaxBytes)} 上限`);
    const existingBytes = Object.values(projectFiles).reduce(
      (t, c) => t + new TextEncoder().encode(c).length,
      0,
    );
    if (existingBytes + entries.reduce((t, { file }) => t + file.size, 0) > importTotalMaxBytes) {
      return setImportError(
        `待构建文件合计超过 ${formatBytes(importTotalMaxBytes)} 上限，请减少文件后重试`,
      );
    }
    setReading(true);
    setImportError(null);
    try {
      const contents = await Promise.all(
        entries.map(async ({ file, path }) => [path, await file.text()] as const),
      );
      setProjectFiles((values) => ({ ...values, ...Object.fromEntries(contents) }));
    } catch {
      setImportError('读取文件失败，请重试');
    } finally {
      setReading(false);
    }
  };

  const submitBuild = async () => {
    if (Object.keys(projectFiles).length === 0) return;
    if (new TextEncoder().encode(JSON.stringify({ projectFiles })).length > importBodyMaxBytes) {
      return setImportError(
        `提交内容超过 ${formatBytes(importBodyMaxBytes)} 上限，请减少文件后重试`,
      );
    }
    setImportError(null);
    try {
      await createVersion.mutateAsync({ id: p.domain.id, projectFiles });
      setProjectFiles({});
      blockerRef.current.reset?.();
      toastSuccess('已提交构建');
    } catch (error) {
      setImportError(errorMessage(error));
    }
  };

  const versionColumns: DataColumn<DataDomainVersion>[] = [
    {
      id: 'version',
      header: '版本',
      locked: true,
      width: 'minmax(150px,1.2fr)',
      cell: (v) => (
        <div className="flex items-center gap-2">
          <code className="font-mono text-xs text-muted-foreground">{shortId(v.id)}</code>
          {v.id === p.domain.onlineVersionId ? <Badge variant="secondary">在线</Badge> : null}
        </div>
      ),
    },
    {
      id: 'status',
      header: '状态',
      width: '120px',
      cell: (v) => <BuildStatusLabel status={v.status} />,
    },
    col.date('updatedAt', '更新时间', (v) => v.updatedAt, { mode: 'relative', width: '140px' }),
    col.actions(
      (v) => (
        <>
          <Button
            variant="outline"
            size="sm"
            aria-label={`查看版本 ${shortId(v.id)} 的构建日志`}
            onClick={(e) => {
              logTriggerRef.current = e.currentTarget;
              p.onSelectVersion(v.id);
            }}
          >
            日志
          </Button>
          {p.canPublish && v.status === 'ready' && v.id !== p.domain.onlineVersionId ? (
            <Button
              variant="outline"
              size="sm"
              disabled={interacting}
              title="切换为在线版本（用于发布/回退）"
              aria-label="切换为在线版本（用于发布/回退）"
              onClick={() => confirmPublish.ask(v)}
            >
              <RotateCcw data-icon="inline-start" /> 切换为在线版本
            </Button>
          ) : null}
        </>
      ),
      { width: '210px' },
    ),
  ];

  return (
    <>
      <PageSection title="版本">
        <ListStateBoundary
          isLoading={p.versionsPending}
          error={p.versionsError}
          onRetry={p.onRetryVersions}
          loadingRows={3}
          isEmpty={p.versions.length === 0}
          empty={{
            icon: <Upload aria-hidden="true" />,
            title: '发布首个构建版本',
            description: '在下方导入 Wren 项目文件或从数据库生成 MDL 草稿以创建版本。',
          }}
        >
          <DataTable
            rows={p.versions}
            columns={versionColumns}
            rowKey={(v) => v.id}
            label="构建版本列表"
            hideRowCount
          />
        </ListStateBoundary>
      </PageSection>

      {p.canBuild ? (
        <PageSection title="导入 Wren 项目文件并构建">
          <Field data-disabled={interacting} data-invalid={Boolean(importError)}>
            <div className="flex flex-wrap items-center gap-2">
              <FileInput
                multiple
                accept={buildFileAccept}
                disabled={interacting}
                className="contents"
                onValueChange={(files, d) => {
                  d.cancel();
                  void addFiles(files);
                }}
              >
                <FileInputTrigger id={`${p.domain.id}-project-files`} variant="outline">
                  <Upload data-icon="inline-start" /> 选择文件
                </FileInputTrigger>
              </FileInput>
              <FileInput
                directory
                disabled={interacting}
                className="contents"
                onValueChange={(files, d) => {
                  d.cancel();
                  void addFiles(files);
                }}
              >
                <FileInputTrigger id={`${p.domain.id}-project-directory`} variant="outline">
                  选择文件夹
                </FileInputTrigger>
              </FileInput>
              <Button
                type="button"
                disabled={
                  interacting || Object.keys(projectFiles).length === 0 || importError !== null
                }
                aria-busy={createVersion.isPending}
                onClick={() => void submitBuild()}
              >
                {createVersion.isPending ? '提交中…' : '构建新版本'}
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={interacting}
                aria-busy={generateMdl.isPending}
                onClick={() =>
                  generateMdl.mutate(p.domain.id, {
                    onSuccess: () => toastSuccess('已提交结构反射，正在生成草稿版本'),
                    onError: toastError,
                  })
                }
              >
                <Database data-icon="inline-start" />{' '}
                {generateMdl.isPending ? '提交中…' : '从数据库生成 MDL 草稿'}
              </Button>
            </div>
            <FieldDescription>
              多选文件或选择整个项目文件夹；目录层级会保留。单个文件不超过{' '}
              {formatBytes(importFileMaxBytes)}，合计不超过 {formatBytes(importTotalMaxBytes)}
              ，提交后由构建队列处理。
            </FieldDescription>
          </Field>
          {Object.keys(projectFiles).length > 0 ? (
            <ul aria-label="待构建文件" className="border-t">
              {Object.entries(projectFiles).map(([name, content]) => (
                <li
                  key={name}
                  className="flex items-center gap-3 border-b py-1.5 text-sm last:border-b-0"
                >
                  <span className="min-w-0 flex-1 truncate font-mono text-xs" title={name}>
                    {name}
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {formatBytes(new TextEncoder().encode(content).length)}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`移除 ${name}`}
                    disabled={interacting}
                    onClick={() => {
                      setImportError(null);
                      setProjectFiles((values) =>
                        Object.fromEntries(Object.entries(values).filter(([k]) => k !== name)),
                      );
                    }}
                  >
                    <X />
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
          <FieldError>{importError}</FieldError>
        </PageSection>
      ) : null}

      {p.selectedVersionId ? (
        <DataDomainVersionDialog
          domainId={p.domain.id}
          versionId={p.selectedVersionId}
          finalFocus={() => (logTriggerRef.current?.isConnected ? logTriggerRef.current : null)}
          onClose={() => p.onSelectVersion(undefined)}
        />
      ) : null}

      <ActionConfirm
        state={confirmPublish}
        title="切换在线版本"
        description={(v) =>
          `将在线版本切换为 ${shortId(v.id)}。可用于发布新版本或回退到旧版本，切换后新查询立即使用该版本。`
        }
        confirmLabel="切换"
        tone="default"
      />

      <ConfirmDialog
        open={importBlocker.status === 'blocked'}
        onClose={() => importBlocker.reset?.()}
        title="放弃待构建文件？"
        description={building ? '正在读取或提交文件，请等待完成。' : '离开后已选文件会丢失。'}
        confirmLabel="放弃并离开"
        confirmDisabled={building}
        onConfirm={async () => importBlocker.proceed()}
      />
    </>
  );
}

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
    () => [...readyVersions].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)),
    [readyVersions],
  );
  const { control, handleSubmit, reset, watch, formState } = useZodForm(
    dataDomainEnrichInputSchema,
    {
      defaultValues: { sourceVersionId: orderedVersions[0]?.id ?? '', instruction: '' },
    },
  );
  const sourceVersionId = watch('sourceVersionId');
  const instruction = watch('instruction');
  const noReadyVersions = orderedVersions.length === 0;
  const pending = enrich.isPending;
  const blockerPending = pending || decide.isPending;
  const blocker = useFormBlocker(formState.isDirty, blockerPending, { ignoreSamePath: true });

  useEffect(() => {
    if (orderedVersions.length === 0 || orderedVersions.some((v) => v.id === sourceVersionId))
      return;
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

  const decideProposal = (decision: 'approve' | 'reject') => {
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

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {canBuild ? (
        <form className="flex min-w-0 flex-col gap-4" onSubmit={submit}>
          <RhfSelect
            control={control}
            name="sourceVersionId"
            id="data-domain-enrich-source"
            label="源版本"
            options={orderedVersions.map((v) => ({
              value: v.id,
              label: `${shortId(v.id)} · ${formatRelative(v.createdAt)}`,
            }))}
            placeholder="选择就绪版本"
            disabled={pending || noReadyVersions}
            description={noReadyVersions ? '需先有就绪版本才能生成提案。' : undefined}
          />
          <RhfTextarea
            control={control}
            name="instruction"
            id="data-domain-enrich-instruction"
            label="生成指令"
            rows={3}
            disabled={pending}
            placeholder="例如：补充模型的业务含义、常用指标口径与示例查询"
          />
          <div className="flex items-center gap-2">
            <Button
              type="submit"
              disabled={pending || noReadyVersions || instruction.trim() === ''}
              aria-busy={pending}
            >
              <Sparkles data-icon="inline-start" /> {pending ? '提交中…' : '生成提案'}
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
          {(proposals.data ?? []).map((proposal) => {
            const meta = proposalStatusMeta[proposal.status];
            const Icon = meta.icon;
            return (
              <li
                key={proposal.id}
                className="flex flex-wrap items-start gap-x-4 gap-y-2 border-b py-2.5 last:border-b-0"
              >
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <StatusBadge tone={meta.tone}>
                      <Icon className={meta.spin ? 'animate-spin' : undefined} aria-hidden="true" />
                      {meta.label}
                    </StatusBadge>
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
                    onClick={(e) => {
                      viewTriggerRef.current = e.currentTarget;
                      setViewing(proposal.id);
                    }}
                  >
                    <Eye data-icon="inline-start" /> 查看差异
                  </Button>
                ) : null}
              </li>
            );
          })}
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
            detail.data?.status === 'ready' && canBuild ? (
              <div className="flex justify-end gap-2">
                {(['reject', 'approve'] as const).map((kind) => {
                  const busyKind = decide.isPending && decide.variables?.decision === kind;
                  return (
                    <Button
                      key={kind}
                      variant={kind === 'reject' ? 'outline' : 'default'}
                      disabled={decide.isPending}
                      aria-busy={busyKind}
                      onClick={() => decideProposal(kind)}
                    >
                      {busyKind ? '处理中…' : kind === 'reject' ? '拒绝' : '批准'}
                    </Button>
                  );
                })}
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
                <span className="text-xs text-muted-foreground">
                  源版本 <code className="font-mono">{shortId(detail.data.sourceVersionId)}</code>
                </span>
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
