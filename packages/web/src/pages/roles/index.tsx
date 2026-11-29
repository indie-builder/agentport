import { PERMISSION_IDS } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useSearch } from '@tanstack/react-router';
import { type ExpandedState, useTable } from '@tanstack/react-table';
import { Plus, RotateCcw, Save } from 'lucide-react';
import { type RefObject, useCallback, useEffect, useMemo, useState } from 'react';
import { type Control, useFieldArray, useFormState, useWatch } from 'react-hook-form';
import {
  Page,
  PageBody,
  PageHeader,
  PageNote,
  PageToolbar,
  PageTopbar,
} from '../../components/page.js';
import { SearchInput } from '../../components/search-input.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import { FieldError } from '../../components/ui/field.js';
import { buildPermissionTree, can, filterPermissionTree } from '../../lib/access.js';
import { useFormBlocker } from '../../lib/form.js';
import {
  meQuery,
  permissionCatalogQuery,
  roleMatrixQuery,
  useSaveRoleMatrix,
} from '../../lib/queries.js';
import { rolesSearchSchema } from '../../routes/-search.js';
import {
  type Baseline,
  countChangedLeaves,
  EMPTY_PERMISSIONS,
  type FormValues,
  type MatrixRow,
  type RecentAction,
  roleKey,
  treeRows,
  useRoleMatrixEditor,
} from './matrix-utils.js';
import { matrixColumns, matrixFeatures, PermissionMatrix } from './permission-matrix.js';
import { RoleMatrixDialogs, RoleSettingsSheet, useRoleSheetRoute } from './role-settings-sheet.js';

export function RolesPage() {
  const me = useQuery(meQuery);
  const matrix = useQuery(roleMatrixQuery);
  const save = useSaveRoleMatrix();
  const catalog = useQuery(permissionCatalogQuery);
  const canManage = can(me.data, 'roles.manage');
  const search = rolesSearchSchema.parse(useSearch({ strict: false }) ?? {});
  const query = search.q ?? '';
  const permissions = catalog.data?.permissions ?? EMPTY_PERMISSIONS;
  const searching = query.trim().length > 0;

  const [expanded, setExpanded] = useState<ExpandedState>(true);
  const [conflict, setConflict] = useState<string | null>(null);
  const [reloadOpen, setReloadOpen] = useState(false);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [saveConfirmOpen, setSaveConfirmOpen] = useState(false);
  const [saveChangeCount, setSaveChangeCount] = useState(0);

  const onClearFeedback = useCallback(() => {
    setConflict(null);
    setError(null);
  }, []);
  const editor = useRoleMatrixEditor({
    permissions,
    searching,
    onClearFeedback,
    onConflict: setConflict,
    onError: setError,
    saveMatrix: save,
  });
  const { control, getValues, trigger } = editor.form;
  const { fields, append, remove } = useFieldArray({ control, name: 'roles' });
  const { errors, isDirty: dirty, isSubmitting, defaultValues } = useFormState({ control });
  const pending = save.isPending || isSubmitting;
  const baseline = useMemo<Baseline>(
    () =>
      new Map(
        (defaultValues?.roles ?? []).flatMap((role) =>
          role?.roleId == null ? [] : [[role.roleId, role]],
        ),
      ),
    [defaultValues],
  );

  const tree = useMemo(() => buildPermissionTree(permissions), [permissions]);
  const visibleTree = useMemo(() => filterPermissionTree(tree, query), [tree, query]);
  const rows = useMemo(() => treeRows(visibleTree), [visibleTree]);
  const table = useTable<typeof matrixFeatures, MatrixRow>({
    features: matrixFeatures,
    columns: matrixColumns,
    data: rows,
    getRowId: (row) => row.id,
    getSubRows: (row) => (row.kind === 'group' ? row.children : undefined),
    state: { expanded: searching ? true : expanded },
    onExpandedChange: setExpanded,
    autoResetExpanded: false,
  });

  useEffect(() => {
    const data = matrix.data;
    if (!data || editor.loadedRevision.current === data.revision) return;
    if (dirty) {
      setConflict(
        '角色矩阵已在其他窗口更新。当前草稿已保留，保存时会再次校验版本；重新加载会放弃草稿。',
      );
      return;
    }
    editor.resetMatrix(data);
  }, [matrix.data, dirty, editor]);

  const blocker = useFormBlocker(dirty, pending, { ignoreSamePath: true });
  const route = useRoleSheetRoute({ fields, searchRole: search.role, deleteTarget });

  if (
    matrix.isPending ||
    catalog.isPending ||
    (matrix.isError && !matrix.data) ||
    catalog.isError ||
    editor.loadedRevision.current === null
  ) {
    const loading = matrix.isPending || catalog.isPending;
    return (
      <Page>
        <PageTopbar>
          <PageHeader title="角色" />
        </PageTopbar>
        <PageBody>
          {loading ? (
            <LoadingState rows={5} />
          ) : (
            <ErrorState
              error={matrix.error ?? catalog.error ?? new Error('角色矩阵不可用')}
              onRetry={() => {
                void matrix.refetch();
                void catalog.refetch();
              }}
            />
          )}
        </PageBody>
      </Page>
    );
  }

  return (
    <Page>
      <PageTopbar>
        <PageHeader
          title="角色"
          className="shrink-0"
          actions={
            canManage ? (
              <>
                <Button
                  ref={route.newRoleButton}
                  variant="outline"
                  onClick={() => {
                    append(
                      {
                        roleId: null,
                        systemKey: null,
                        name: `新角色 ${fields.length + 1}`,
                        scopes: PERMISSION_IDS.map(() => []),
                      },
                      { shouldFocus: false },
                    );
                    route.beginAddRole();
                    setConflict(null);
                  }}
                  disabled={pending}
                >
                  <Plus data-icon="inline-start" /> 新建角色
                </Button>
                <Button
                  disabled={!dirty || pending || Boolean(errors.roles)}
                  aria-busy={pending}
                  onClick={() => {
                    setSaveChangeCount(
                      countChangedLeaves(getValues('roles'), baseline, permissions),
                    );
                    setSaveConfirmOpen(true);
                  }}
                >
                  <Save data-icon="inline-start" /> {pending ? '正在保存…' : '保存更改'}
                </Button>
              </>
            ) : null
          }
        />
        <PageToolbar className="shrink-0">
          <SearchInput
            label="搜索权限"
            placeholder="搜索功能或权限…"
            value={query}
            onChange={route.setQuery}
            className="w-56 min-w-0"
          />
          <div className="flex items-center gap-2">
            {(
              [
                ['全部展开', true],
                ['全部收起', false],
              ] as const
            ).map(([label, expand]) => (
              <Button
                key={label}
                variant="outline"
                size="sm"
                disabled={searching}
                title={searching ? '搜索期间自动展开匹配路径，清空搜索后可恢复折叠' : undefined}
                onClick={() => table.toggleAllRowsExpanded(expand)}
              >
                {label}
              </Button>
            ))}
          </div>
          <MatrixFeedback
            control={control}
            baseline={baseline}
            permissions={permissions}
            recentAction={editor.recentAction}
          />
        </PageToolbar>
      </PageTopbar>
      <PageBody className="overflow-hidden">
        {conflict ? (
          <PageNote
            tone="danger"
            title="保存冲突"
            description={conflict}
            action={
              <Button
                variant="outline"
                size="sm"
                disabled={pending}
                onClick={() => {
                  setReloadOpen(true);
                  setReloadError(null);
                }}
              >
                <RotateCcw data-icon="inline-start" /> 重新加载
              </Button>
            }
          />
        ) : null}
        {error ? <FieldError>{error}</FieldError> : null}
        {!canManage ? (
          <p className="text-sm text-muted-foreground">
            当前角色只有查看权限；修改角色矩阵需要 roles.manage。
          </p>
        ) : null}
        {searching && visibleTree.length === 0 ? (
          <EmptyState
            variant="filter"
            scale="section"
            title="没有匹配的权限项"
            activeFilters={[
              {
                key: 'q',
                label: '关键词',
                value: query.trim(),
                onRemove: () => route.setQuery(''),
              },
            ]}
            action={
              <Button variant="outline" size="sm" onClick={() => route.setQuery('')}>
                清除搜索
              </Button>
            }
          />
        ) : (
          <PermissionMatrix
            rows={table.getRowModel().rows}
            fields={fields}
            control={control}
            baseline={baseline}
            tree={tree}
            canManage={canManage}
            pending={pending}
            searching={searching}
            onOpenSettings={route.openSettings}
            onToggleLeaf={editor.toggleLeaf}
            onToggleGroup={editor.toggleGroup}
          />
        )}
      </PageBody>
      {route.settingsRole === undefined ? null : (
        <RoleSettingsSheet
          key={route.settingsRole.id}
          open={route.settingsDialog.open}
          onOpenChangeComplete={route.settingsDialog.onOpenChangeComplete}
          role={route.settingsRole}
          index={route.settingsIndex}
          control={control}
          baseline={baseline}
          permissions={permissions}
          canManage={canManage}
          pending={pending}
          finalFocus={route.finalFocus}
          onClose={route.closeDialog}
          onDelete={setDeleteTarget}
          onChangeName={editor.changeName}
          onChangeScopes={editor.changeScopes}
        />
      )}
      <RoleMatrixDialogs
        reloadOpen={reloadOpen}
        reloadError={reloadError}
        onCloseReload={() => {
          setReloadOpen(false);
          setReloadError(null);
        }}
        onReload={async () => {
          setError(null);
          setReloadError(null);
          const result = await matrix.refetch({ throwOnError: true });
          if (!result.data) return;
          editor.resetMatrix(result.data);
          setReloadOpen(false);
        }}
        onReloadError={setReloadError}
        blocker={blocker}
        deleteTarget={deleteTarget}
        onCloseDelete={() => setDeleteTarget(null)}
        onDelete={async () => {
          const index = fields.findIndex((role) => roleKey(role) === deleteTarget);
          if (index !== -1) remove(index);
          void trigger('roles');
          setDeleteTarget(null);
          setConflict(null);
          route.closeSettings(deleteTarget);
        }}
        finalFocus={route.finalFocus}
        saveConfirmOpen={saveConfirmOpen}
        saveChangeCount={saveChangeCount}
        onCloseSave={() => setSaveConfirmOpen(false)}
        onSave={editor.submit}
      />
    </Page>
  );
}

function MatrixFeedback(p: {
  control: Control<FormValues>;
  baseline: Baseline;
  permissions: readonly (typeof EMPTY_PERMISSIONS)[number][];
  recentAction: RefObject<RecentAction | null>;
}) {
  const roles = useWatch({ control: p.control, name: 'roles' });
  const { isDirty } = useFormState({ control: p.control });
  const changed = countChangedLeaves(roles, p.baseline, p.permissions);
  const recent = changed > 0 ? p.recentAction.current : null;
  return (
    <span className="ml-auto flex items-center gap-3 text-xs text-muted-foreground">
      <span role="status">
        {recent === null ? '' : `${recent.roleName}：${recent.label} ${recent.action}`}
      </span>
      {changed > 0 ? (
        <span role="note" aria-label="未保存权限变更">
          {changed} 项权限未保存
        </span>
      ) : null}
      {isDirty && changed === 0 ? <span>有未保存的更改</span> : null}
    </span>
  );
}
