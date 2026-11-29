import type { ContentPolicy } from '@agentport/shared';
import { useRef, useState } from 'react';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { CopyButton } from '../../components/copy-button.js';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import {
  ListStateBoundary,
  MappedStatusBadge,
  useEntitySnapshot,
} from '../../components/list-scaffold.js';
import { Button } from '../../components/ui/button.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
import { formatDateTime } from '../../lib/format.js';
import {
  useDeleteSecurityPolicy,
  useSecurityPolicies,
  useUpdateSecurityPolicy,
} from '../../lib/queries.js';
import { col } from '../../lib/table-columns.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { SecurityDetailRows } from './detail-rows.js';
import { PolicyDialog } from './policy-dialog.js';
import { DIRECTION_LABEL, MATCH_LABEL, POLICY_ACTION_MAP, POLICY_ENABLED_MAP } from './shared.js';

function policyColumns(
  onInspect: (policy: ContentPolicy, trigger: HTMLElement) => void,
): DataColumn<ContentPolicy>[] {
  return [
    col.text('name', '名称', (p) => p.name, {
      locked: true,
      width: 'minmax(180px,1.5fr)',
      strong: true,
    }),
    col.text('direction', '方向', (p) => DIRECTION_LABEL[p.direction], {
      width: '72px',
      sortable: false,
    }),
    col.status('action', '动作', (p) => p.action, POLICY_ACTION_MAP, {
      width: '96px',
      sortable: false,
    }),
    col.text('matchType', '匹配类型', (p) => MATCH_LABEL[p.matchType], {
      width: '88px',
      sortable: false,
    }),
    col.status('enabled', '状态', (p) => (p.enabled ? 'on' : 'off'), POLICY_ENABLED_MAP, {
      width: '76px',
      sortable: false,
    }),
    col.mono('pattern', '匹配规则', (p) => p.pattern, {
      width: 'minmax(160px,1.2fr)',
      hiddenByDefault: true,
      sortable: false,
    }),
    col.mono('agentId', '专家范围', (p) => p.agentId, {
      width: 'minmax(120px,1fr)',
      hiddenByDefault: true,
      sortable: false,
      fallback: '全部专家',
    }),
    {
      id: 'priority',
      header: '优先级',
      numeric: true,
      width: '76px',
      hiddenByDefault: true,
      sortValue: (p) => p.priority,
      cell: (p) => p.priority,
    },
    {
      id: 'version',
      header: '版本',
      numeric: true,
      width: '64px',
      hiddenByDefault: true,
      sortValue: (p) => p.version,
      cell: (p) => `v${p.version}`,
    },
    col.date('updatedAt', '更新时间', (p) => p.updatedAt, {
      width: '112px',
      hiddenByDefault: true,
      mode: 'relative',
    }),
    col.actions(
      (p) => (
        <Button
          variant="ghost"
          size="sm"
          aria-label={`查看策略 ${p.name} 详情`}
          onClick={(e) => onInspect(p, e.currentTarget)}
        >
          详情
        </Button>
      ),
      { width: '80px', locked: false },
    ),
  ];
}

export function PoliciesSection({
  canManage,
  creating,
  onCreatingChange,
}: {
  canManage: boolean;
  creating: boolean;
  onCreatingChange: (open: boolean) => void;
}) {
  const policies = useSecurityPolicies();
  const update = useUpdateSecurityPolicy();
  const remove = useDeleteSecurityPolicy();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editing, setEditing] = useState<ContentPolicy | null>(null);
  const [deleting, setDeleting] = useState<ContentPolicy | null>(null);
  const [toggling, setToggling] = useState(false);
  const triggerRef = useRef<HTMLElement | null>(null);
  const rows = policies.data ?? [];

  const displayedRow = useEntitySnapshot(
    selectedId ? (rows.find((r) => r.id === selectedId) ?? null) : null,
  );
  const sheet = useDialogClose(() => setSelectedId(null), selectedId !== null);

  const openInspector = (policy: ContentPolicy, trigger: HTMLElement) => {
    triggerRef.current = trigger;
    setSelectedId(policy.id);
  };

  const toggleEnabled = async (policy: ContentPolicy) => {
    if (toggling) return;
    setToggling(true);
    try {
      await update.mutateAsync({ id: policy.id, input: { enabled: !policy.enabled } });
      toastSuccess(policy.enabled ? '策略已停用' : '策略已启用');
    } catch (cause) {
      toastError(cause);
    } finally {
      setToggling(false);
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <ListStateBoundary
        isLoading={policies.isPending}
        loadingRows={4}
        error={policies.data === undefined ? policies.error : undefined}
        errorTitle="内容策略没有加载出来"
        refreshError={policies.data !== undefined && policies.isError ? policies.error : undefined}
        onRetry={() => void policies.refetch()}
        isEmpty={rows.length === 0}
        empty={{
          specimen: 'security',
          title: '建立内容安全策略',
          description: '定义入站与出站检测规则，支持拦截、脱敏或转交人工审批。',
          action: canManage ? (
            <Button variant="outline" size="sm" onClick={() => onCreatingChange(true)}>
              新建策略
            </Button>
          ) : undefined,
        }}
      >
        <div className="flex items-center justify-end">
          <span role="status" className="text-xs tabular-nums text-muted-foreground">
            共 {rows.length} 条策略
          </span>
        </div>
        <DataTable
          rows={rows}
          columns={policyColumns(openInspector)}
          rowKey={(p) => p.id}
          rowLabel={(p) => p.name}
          label="内容策略"
          storageKey="pace.security.policies-columns"
          hideRowCount
          onRowClick={openInspector}
        />
      </ListStateBoundary>

      <InspectorSheet
        open={sheet.open}
        onOpenChange={(next) => {
          if (!next && !toggling) sheet.close();
        }}
        onOpenChangeComplete={sheet.onOpenChangeComplete}
        size="md"
        title={displayedRow?.name ?? '策略详情'}
        eyebrow={
          displayedRow ? (
            <MappedStatusBadge
              value={displayedRow.enabled ? 'on' : 'off'}
              map={POLICY_ENABLED_MAP}
            />
          ) : null
        }
        description={
          displayedRow
            ? `v${displayedRow.version} · 更新于 ${formatDateTime(displayedRow.updatedAt)}`
            : undefined
        }
        closeDisabled={toggling}
        finalFocus={() => (triggerRef.current?.isConnected ? triggerRef.current : null)}
        footer={
          canManage && displayedRow ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button
                variant="destructive"
                size="sm"
                disabled={toggling}
                onClick={() => setDeleting(displayedRow)}
              >
                删除
              </Button>
              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={toggling}
                  aria-busy={toggling}
                  onClick={() => void toggleEnabled(displayedRow)}
                >
                  {displayedRow.enabled ? '停用' : '启用'}
                </Button>
                <Button size="sm" disabled={toggling} onClick={() => setEditing(displayedRow)}>
                  编辑
                </Button>
              </div>
            </div>
          ) : undefined
        }
      >
        {displayedRow ? (
          <div className="flex flex-col gap-6">
            <section className="flex flex-col gap-3">
              <h2 className="text-sm font-medium text-fg">基础信息</h2>
              <SecurityDetailRows
                rows={[
                  { label: '方向', value: DIRECTION_LABEL[displayedRow.direction] },
                  {
                    label: '动作',
                    value: (
                      <MappedStatusBadge value={displayedRow.action} map={POLICY_ACTION_MAP} />
                    ),
                  },
                  { label: '匹配类型', value: MATCH_LABEL[displayedRow.matchType] },
                  { label: '优先级', value: displayedRow.priority, mono: true },
                  { label: '区分大小写', value: displayedRow.caseSensitive ? '是' : '否' },
                  displayedRow.agentId
                    ? { label: '专家范围', value: displayedRow.agentId, copyLabel: '复制专家 ID' }
                    : { label: '专家范围', value: '全部专家' },
                  { label: '策略 ID', value: displayedRow.id, copyLabel: '复制策略 ID' },
                  { label: '创建时间', value: formatDateTime(displayedRow.createdAt), mono: true },
                  { label: '更新时间', value: formatDateTime(displayedRow.updatedAt), mono: true },
                ]}
              />
            </section>

            <section className="flex flex-col gap-2 border-t border-line pt-5">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-medium text-fg">匹配规则</h2>
                <CopyButton
                  value={displayedRow.pattern}
                  label="复制规则"
                  className="-my-1 -mr-1.5 shrink-0"
                />
              </div>
              <pre className="overflow-x-auto rounded-item border border-code-line bg-code p-3 font-mono text-xs leading-5 whitespace-pre-wrap text-fg [overflow-wrap:anywhere]">
                {displayedRow.pattern}
              </pre>
            </section>

            {displayedRow.description ? (
              <section className="flex flex-col gap-2 border-t border-line pt-5">
                <h2 className="text-sm font-medium text-fg">描述</h2>
                <p className="text-sm leading-6 text-fg [overflow-wrap:anywhere]">
                  {displayedRow.description}
                </p>
              </section>
            ) : null}
          </div>
        ) : null}
      </InspectorSheet>

      {creating ? <PolicyDialog onClose={() => onCreatingChange(false)} /> : null}
      {editing ? <PolicyDialog policy={editing} onClose={() => setEditing(null)} /> : null}
      {deleting ? (
        <ConfirmDialog
          open
          title="删除内容策略"
          description={`删除「${deleting.name}」后，新请求不再按此策略检查；已有事件记录保留。`}
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            const deletedId = deleting.id;
            await remove.mutateAsync(deletedId);
            toastSuccess('策略已删除');
            if (selectedId === deletedId) sheet.close();
          }}
        />
      ) : null}
    </div>
  );
}
