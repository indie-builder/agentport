import {
  type ViolationCase,
  type ViolationCaseStatus,
  violationCaseStatusSchema,
  violationCaseUpdateSchema,
} from '@agentport/shared';
import { useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { ShieldCheck } from 'lucide-react';
import { useCallback, useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import { DraftGuardDialogs, useDraftGuard } from '../../components/draft-guard.js';
import { FilterSelect } from '../../components/filter-select.js';
import { RhfInput, RhfSelect, RhfTextarea } from '../../components/form-fields.js';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import {
  ListStateBoundary,
  MappedStatusBadge,
  useEntitySnapshot,
} from '../../components/list-scaffold.js';
import { RecordRows } from '../../components/record-rows.js';
import { Button } from '../../components/ui/button.js';
import { FieldError, FieldGroup } from '../../components/ui/field.js';
import { errorMessage } from '../../lib/api.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
import { formatDateTime, shortId } from '../../lib/format.js';
import { useSecurityViolations, useUpdateSecurityViolation } from '../../lib/queries.js';
import { buildFilterChips, patchSearch } from '../../lib/search.js';
import { col } from '../../lib/table-columns.js';
import { toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import {
  CopyableCodeRow,
  RunLinkRow,
  SEVERITY_MAP,
  SecurityCountBar,
  SUBJECT_LABEL,
  VIOLATION_STATUS_ITEMS,
  VIOLATION_STATUS_LABEL,
  VIOLATION_STATUS_MAP,
  VIOLATION_STATUS_OPTIONS,
} from './shared.js';

const VIOLATION_FORM_ID = 'security-violation-form';
const violationFormSchema = z.object({
  status: violationCaseStatusSchema,
  assigneeBusinessId: z.string().max(160),
  resolution: violationCaseUpdateSchema.shape.resolution.unwrap().unwrap(),
});

function ViolationInspectorSheet({
  violation,
  canManage,
  backTo,
  finalFocus,
  onClosed,
}: {
  violation: ViolationCase;
  canManage: boolean;
  backTo: string;
  finalFocus: () => HTMLElement | null;
  onClosed: () => void;
}) {
  const sheet = useDialogClose(onClosed);
  const update = useUpdateSecurityViolation();
  const { control, handleSubmit, formState } = useZodForm(violationFormSchema, {
    defaultValues: {
      status: violation.status,
      assigneeBusinessId: violation.assigneeBusinessId ?? '',
      resolution: violation.resolution ?? '',
    },
  });
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const pending = update.isPending && !saved;
  const guard = useDraftGuard(canManage && !saved && formState.isDirty, pending, sheet.close);

  const submit = handleSubmit(
    async (values) => {
      if (!canManage || pending) return;
      setError(null);
      try {
        await update.mutateAsync({
          id: violation.id,
          input: {
            status: values.status,
            assigneeBusinessId: values.assigneeBusinessId.trim() || null,
            resolution: values.resolution.trim() || null,
          },
        });
        toastSuccess('处置已保存');
        setSaved(true);
        guard.finish();
      } catch (cause) {
        setError(errorMessage(cause));
      }
    },
    () => setError(null),
  );

  return (
    <>
      <InspectorSheet
        open={sheet.open}
        onOpenChange={(next) => {
          if (!next) guard.close();
        }}
        onOpenChangeComplete={sheet.onOpenChangeComplete}
        size="md"
        title={violation.policyName}
        eyebrow={
          <div className="flex items-center gap-1.5">
            <MappedStatusBadge value={violation.severity} map={SEVERITY_MAP} />
            <MappedStatusBadge value={violation.status} map={VIOLATION_STATUS_MAP} />
          </div>
        }
        description={`${SUBJECT_LABEL[violation.subjectKind]} · ${violation.subjectId}`}
        closeDisabled={pending}
        finalFocus={finalFocus}
        footer={
          canManage ? (
            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pending}
                onClick={guard.close}
              >
                取消
              </Button>
              <Button
                type="submit"
                form={VIOLATION_FORM_ID}
                size="sm"
                disabled={pending}
                aria-busy={pending}
              >
                {pending ? '正在保存…' : '保存处置'}
              </Button>
            </div>
          ) : undefined
        }
      >
        <div className="flex flex-col gap-6">
          <section className="flex flex-col gap-3">
            <h2 className="text-sm font-medium text-fg">违规信息</h2>
            <RecordRows
              rows={[
                {
                  label: '状态',
                  value: <MappedStatusBadge value={violation.status} map={VIOLATION_STATUS_MAP} />,
                },
                {
                  label: '严重度',
                  value: <MappedStatusBadge value={violation.severity} map={SEVERITY_MAP} />,
                },
                {
                  label: '主体',
                  value: `${SUBJECT_LABEL[violation.subjectKind]} · ${violation.subjectId}`,
                  mono: true,
                },
                {
                  label: '负责人',
                  value: violation.assigneeBusinessId || '未指派',
                  mono: Boolean(violation.assigneeBusinessId),
                },
                { label: '创建时间', value: formatDateTime(violation.createdAt), mono: true },
                { label: '更新时间', value: formatDateTime(violation.updatedAt), mono: true },
                {
                  label: '记录 ID',
                  value: <CopyableCodeRow value={violation.id} label="复制记录 ID" />,
                },
                ...(violation.eventId
                  ? [
                      {
                        label: '关联事件',
                        value: <CopyableCodeRow value={violation.eventId} label="复制事件 ID" />,
                      },
                    ]
                  : []),
                ...(violation.runId
                  ? [
                      {
                        label: '关联运行',
                        value: <RunLinkRow runId={violation.runId} backTo={backTo} />,
                      },
                    ]
                  : []),
              ]}
            />
          </section>

          <section className="flex flex-col gap-2 border-t border-line pt-5">
            <h2 className="text-sm font-medium text-fg">违规摘要</h2>
            <p className="rounded-item border border-line bg-sunken p-3 text-sm leading-6 text-fg [overflow-wrap:anywhere]">
              {violation.summary}
            </p>
          </section>

          {canManage ? (
            <section className="flex flex-col gap-3 border-t border-line pt-5">
              <h2 className="text-sm font-medium text-fg">处置更新</h2>
              <form
                id={VIOLATION_FORM_ID}
                aria-label="违规处置"
                noValidate
                onSubmit={(e) => {
                  e.preventDefault();
                  void submit();
                }}
              >
                <FieldGroup className="gap-4">
                  <div className="grid gap-4 sm:grid-cols-2">
                    <RhfSelect
                      control={control}
                      name="status"
                      id="violation-status"
                      label="状态"
                      options={VIOLATION_STATUS_ITEMS}
                      disabled={pending}
                    />
                    <RhfInput
                      control={control}
                      name="assigneeBusinessId"
                      id="violation-assignee"
                      label="负责人"
                      placeholder="业务 ID"
                      disabled={pending}
                    />
                  </div>
                  <RhfTextarea
                    control={control}
                    name="resolution"
                    id="violation-resolution"
                    label="处置说明"
                    rows={4}
                    placeholder="记录核查过程与最终处理结论…"
                    disabled={pending}
                  />
                  <FieldError>{error ?? undefined}</FieldError>
                </FieldGroup>
              </form>
            </section>
          ) : (
            <section className="flex flex-col gap-2 border-t border-line pt-5">
              <h2 className="text-sm font-medium text-fg">处置说明</h2>
              {violation.resolution ? (
                <p className="rounded-item border border-line bg-sunken p-3 text-sm leading-6 text-fg [overflow-wrap:anywhere]">
                  {violation.resolution}
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">暂无处置说明</p>
              )}
            </section>
          )}
        </div>
      </InspectorSheet>
      <DraftGuardDialogs guard={guard} draft="填写的处置内容会丢失。" pending={pending} />
    </>
  );
}

export function ViolationsSection({ canManage }: { canManage: boolean }) {
  const search = useSearch({ from: '/_shell/security' });
  const navigate = useNavigate({ from: '/security' });
  const location = useLocation();
  const status = search.violationStatus ?? 'all';
  const violations = useSecurityViolations(status);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const rows = violations.data?.pages.flatMap((page) => page.items) ?? [];
  const activeViolation = useEntitySnapshot(
    selectedId ? (rows.find((row) => row.id === selectedId) ?? null) : null,
  );
  const backTo = `${location.pathname}${location.searchStr}`;

  const clearFilters = () =>
    void navigate({
      to: '/security',
      search: (prev) => patchSearch(prev, { violationStatus: undefined }),
      replace: true,
    });

  const activeFilters = buildFilterChips([
    status !== 'all' && {
      key: 'violationStatus',
      label: '处置状态',
      value: VIOLATION_STATUS_LABEL[status],
      onRemove: clearFilters,
    },
  ]);

  const isFilteredEmpty = Boolean(violations.data) && rows.length === 0 && activeFilters.length > 0;
  const openInspector = useCallback((violation: ViolationCase, trigger: HTMLElement) => {
    triggerRef.current = trigger;
    setSelectedId(violation.id);
  }, []);

  const columns = useMemo<DataColumn<ViolationCase>[]>(
    () => [
      col.date('createdAt', '时间', (v) => v.createdAt, {
        locked: true,
        width: '112px',
        mode: 'relative',
      }),
      col.text('policy', '策略', (v) => v.policyName, {
        width: 'minmax(140px,1.2fr)',
        strong: true,
      }),
      {
        id: 'subject',
        header: '主体',
        width: 'minmax(120px,1fr)',
        cell: (v) => (
          <span className="flex min-w-0 flex-col">
            <span className="text-fg">{SUBJECT_LABEL[v.subjectKind]}</span>
            <span
              className="block truncate font-mono text-xs text-muted-foreground"
              title={v.subjectId}
            >
              {v.subjectId}
            </span>
          </span>
        ),
      },
      col.status('severity', '严重度', (v) => v.severity, SEVERITY_MAP, {
        width: '76px',
        sortValue: (v) => v.severity,
      }),
      col.status('status', '状态', (v) => v.status, VIOLATION_STATUS_MAP, {
        width: '88px',
        sortable: false,
      }),
      col.mono('assignee', '负责人', (v) => v.assigneeBusinessId, {
        width: 'minmax(100px,1fr)',
        hiddenByDefault: true,
        sortable: false,
        fallback: '未指派',
      }),
      col.text('summary', '摘要', (v) => v.summary, {
        width: 'minmax(160px,1.4fr)',
        hiddenByDefault: true,
        sortable: false,
        muted: true,
      }),
      col.text('resolution', '处置说明', (v) => v.resolution, {
        width: 'minmax(160px,1.4fr)',
        hiddenByDefault: true,
        sortable: false,
        muted: true,
      }),
      col.mono('runId', '运行', (v) => v.runId, {
        width: '96px',
        hiddenByDefault: true,
        sortable: false,
        format: shortId,
      }),
      col.date('updatedAt', '更新时间', (v) => v.updatedAt, {
        width: '112px',
        hiddenByDefault: true,
        mode: 'relative',
      }),
      col.actions(
        (v) => (
          <Button
            variant="ghost"
            size="sm"
            aria-label={`查看违规 ${v.policyName} · ${v.subjectId}`}
            onClick={(e) => openInspector(v, e.currentTarget)}
          >
            查看
          </Button>
        ),
        { width: '80px', locked: false },
      ),
    ],
    [openInspector],
  );

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <SecurityCountBar
        isPending={violations.isPending}
        isError={violations.isError}
        hasNextPage={Boolean(violations.hasNextPage)}
        count={rows.length}
        noun="违规"
        activeFilters={activeFilters}
        isFilteredEmpty={isFilteredEmpty}
        onClearFilters={clearFilters}
        filters={
          <FilterSelect
            value={status}
            onValueChange={(next) =>
              void navigate({
                to: '/security',
                search: (prev) =>
                  patchSearch(prev, {
                    violationStatus: next === 'all' ? undefined : (next as ViolationCaseStatus),
                  }),
                replace: true,
              })
            }
            options={VIOLATION_STATUS_OPTIONS}
            label="按处置状态筛选"
            className="w-36"
          />
        }
      />

      <ListStateBoundary
        isLoading={violations.isPending}
        loadingRows={4}
        error={violations.data === undefined ? violations.error : undefined}
        errorTitle="违规记录没有加载出来"
        refreshError={
          violations.data !== undefined && violations.isError ? violations.error : undefined
        }
        onRetry={() => void violations.refetch()}
        isEmpty={rows.length === 0}
        isFiltered={status !== 'all'}
        activeFilters={activeFilters}
        onClearFilters={clearFilters}
        empty={{
          icon: <ShieldCheck className="size-5" aria-hidden="true" />,
          title: '当前没有违规记录',
          description: '严重违规会生成处置记录并跟踪处理结论。',
        }}
        filteredEmpty={{ title: '没有匹配该状态的违规记录' }}
      >
        <DataTable
          rows={rows}
          columns={columns}
          rowKey={(v) => v.id}
          rowLabel={(v) => `${v.policyName} · ${v.subjectId}`}
          label="违规处置"
          storageKey="pace.security.violations-columns"
          hideRowCount
          onRowClick={openInspector}
        />
        <CursorListFooter
          query={violations}
          errorTitle="下一页加载失败，保留已加载的记录"
          showEndLabel
        />
      </ListStateBoundary>

      {selectedId && activeViolation ? (
        <ViolationInspectorSheet
          key={selectedId}
          violation={activeViolation}
          canManage={canManage}
          backTo={backTo}
          finalFocus={() => (triggerRef.current?.isConnected ? triggerRef.current : null)}
          onClosed={() => setSelectedId(null)}
        />
      ) : null}
    </div>
  );
}
