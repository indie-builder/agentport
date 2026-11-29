import { type AccessScope, PERMISSION_IDS, type PermissionDefinition } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { type ExpandedState, useTable } from '@tanstack/react-table';
import { CheckSquare, Plus, RotateCcw, Save, Trash2 } from 'lucide-react';
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  type Control,
  useController,
  useFieldArray,
  useFormState,
  useWatch,
} from 'react-hook-form';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import { ActionConfirm, useActionConfirm } from '../../components/list-scaffold.js';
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
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { Field, FieldError, FieldLabel } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { ToggleGroup, ToggleGroupItem } from '../../components/ui/toggle-group.js';
import {
  buildPermissionTree,
  can,
  filterPermissionTree,
  SCOPE_LABELS,
  SCOPE_ORDER,
} from '../../lib/access.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
import { useFormBlocker } from '../../lib/form.js';
import {
  meQuery,
  permissionCatalogQuery,
  roleMatrixQuery,
  useSaveRoleMatrix,
} from '../../lib/queries.js';
import { patchSearch } from '../../lib/search.js';
import { rolesSearchSchema } from '../../routes/-search.js';
import {
  type Baseline,
  countChangedLeaves,
  EMPTY_PERMISSIONS,
  EMPTY_SCOPES,
  type FormValues,
  indexOfPermission,
  type MatrixRow,
  type RecentAction,
  type RoleField,
  roleKey,
  treeRows,
  useRoleMatrixEditor,
  useRoleName,
} from './matrix-utils.js';
import { matrixColumns, matrixFeatures, PermissionMatrix } from './permission-matrix.js';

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
  const navigate = useNavigate();

  const [expanded, setExpanded] = useState<ExpandedState>(true);
  const [conflict, setConflict] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [closingRole, setClosingRole] = useState<string>();
  const [addingRole, setAddingRole] = useState(false);
  const settingsTrigger = useRef<HTMLElement | null>(null);
  const newRoleButton = useRef<HTMLButtonElement | null>(null);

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

  const closeSettings = useCallback(
    (key: string | null | undefined) => {
      void navigate({
        to: '/roles',
        search: (prev) => (prev.role === key ? patchSearch(prev, { role: undefined }) : prev),
        replace: true,
      });
    },
    [navigate],
  );

  const openSettings = useCallback(
    (key: string, source: HTMLElement | null) => {
      settingsTrigger.current = source;
      void navigate({ to: '/roles', search: (prev) => patchSearch(prev, { role: key }) });
    },
    [navigate],
  );

  const setQuery = (next: string) =>
    void navigate({
      to: '/roles',
      search: (prev) => patchSearch(prev, { q: next || undefined }),
      replace: true,
    });

  useEffect(() => {
    if (!addingRole) return;
    const role = fields.at(-1);
    if (!role) return;
    setAddingRole(false);
    openSettings(roleKey(role), newRoleButton.current);
  }, [addingRole, fields, openSettings]);

  const reloadConfirm = useActionConfirm<true>(async () => {
    setError(null);
    const result = await matrix.refetch({ throwOnError: true });
    if (result.data) editor.resetMatrix(result.data);
  });

  const deleteConfirm = useActionConfirm<string>(async (target) => {
    const index = fields.findIndex((role) => roleKey(role) === target);
    if (index !== -1) remove(index);
    void trigger('roles');
    setConflict(null);
    closeSettings(target);
  });

  const saveConfirm = useActionConfirm<number>(async () => {
    await editor.submit();
  });

  const settingsIndex = fields.findIndex((role) => roleKey(role) === search.role);
  const settingsRole = fields[settingsIndex];
  const roleChangedWhileClosing = closingRole !== undefined && closingRole !== search.role;
  if (roleChangedWhileClosing) setClosingRole(undefined);
  const settingsDialog = useDialogClose(
    () => closeSettings(closingRole),
    settingsRole !== undefined && deleteConfirm.target === null && !roleChangedWhileClosing,
  );
  const finalFocus = () =>
    settingsTrigger.current?.isConnected ? settingsTrigger.current : newRoleButton.current;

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
                  ref={newRoleButton}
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
                    setAddingRole(true);
                    setConflict(null);
                  }}
                  disabled={pending}
                >
                  <Plus data-icon="inline-start" /> 新建角色
                </Button>
                <Button
                  disabled={!dirty || pending || Boolean(errors.roles)}
                  aria-busy={pending}
                  onClick={() =>
                    saveConfirm.ask(countChangedLeaves(getValues('roles'), baseline, permissions))
                  }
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
            onChange={setQuery}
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
                onClick={() => reloadConfirm.ask(true)}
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
                onRemove: () => setQuery(''),
              },
            ]}
            action={
              <Button variant="outline" size="sm" onClick={() => setQuery('')}>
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
            onOpenSettings={openSettings}
            onToggleLeaf={editor.toggleLeaf}
            onToggleGroup={editor.toggleGroup}
          />
        )}
      </PageBody>
      {settingsRole === undefined ? null : (
        <RoleSettingsSheet
          key={settingsRole.id}
          open={settingsDialog.open}
          onOpenChangeComplete={settingsDialog.onOpenChangeComplete}
          role={settingsRole}
          index={settingsIndex}
          control={control}
          baseline={baseline}
          permissions={permissions}
          canManage={canManage}
          pending={pending}
          finalFocus={finalFocus}
          onClose={() => {
            setClosingRole(search.role);
            settingsDialog.close();
          }}
          onDelete={deleteConfirm.ask}
          onChangeName={editor.changeName}
          onChangeScopes={editor.changeScopes}
        />
      )}
      <ActionConfirm
        state={reloadConfirm}
        title="放弃当前草稿并重新加载？"
        description="重新加载会丢弃本次未保存的修改，并采用服务端最新的角色矩阵。"
        confirmLabel="重新加载"
      />
      <ConfirmDialog
        open={blocker.status === 'blocked'}
        onClose={() => blocker.reset?.()}
        title="放弃未保存的角色矩阵？"
        description="离开后本次修改不会保存。"
        onConfirm={async () => blocker.proceed()}
      />
      <ActionConfirm
        state={deleteConfirm}
        title="删除这个角色？"
        description="保存后该角色及其实例分配会一并移除。系统管理员角色不能删除。"
      />
      <ActionConfirm
        state={saveConfirm}
        title="保存角色权限变更？"
        description={(count) =>
          count > 0
            ? `保存后立即对拥有这些角色的所有成员生效；本次共 ${count} 项权限变更。`
            : '保存后立即对拥有这些角色的所有成员生效。'
        }
        confirmLabel="保存并生效"
        tone="default"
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

function RoleSettingsSheet(p: {
  open: boolean;
  onOpenChangeComplete: (open: boolean) => void;
  role: RoleField;
  index: number;
  control: Control<FormValues>;
  baseline: Baseline;
  permissions: readonly PermissionDefinition[];
  canManage: boolean;
  pending: boolean;
  finalFocus: () => HTMLElement | null;
  onClose: () => void;
  onDelete: (key: string) => void;
  onChangeName: (index: number, name: string) => void;
  onChangeScopes: (index: number, leaf: PermissionDefinition, scopes: AccessScope[]) => void;
}) {
  const { field } = useController({ control: p.control, name: `roles.${p.index}.name` });
  const { name, displayName, error } = useRoleName(p.control, p.index, p.role.roleId, p.baseline);
  const scopes = useWatch({ control: p.control, name: `roles.${p.index}.scopes`, exact: false });
  const [scopeQuery, setScopeQuery] = useState('');
  const granted = useMemo(
    () => p.permissions.filter((leaf) => (scopes[indexOfPermission(leaf.id)]?.length ?? 0) > 0),
    [p.permissions, scopes],
  );
  const needle = scopeQuery.trim().toLowerCase();
  const filteredGranted = useMemo(() => {
    if (!needle) return granted;
    return granted.filter(
      (leaf) =>
        leaf.label.toLowerCase().includes(needle) ||
        leaf.id.toLowerCase().includes(needle) ||
        leaf.treePath.some((s) => s.toLowerCase().includes(needle)),
    );
  }, [granted, needle]);
  const groupedScopes = useMemo(() => {
    const domains = [...new Set(filteredGranted.map((leaf) => leaf.treePath[0] ?? '其他'))];
    return domains.map((domain) => ({
      domain,
      leaves: filteredGranted.filter((leaf) => (leaf.treePath[0] ?? '其他') === domain),
    }));
  }, [filteredGranted]);
  const disabled = !p.canManage || p.pending;
  const key = roleKey(p.role);

  return (
    <InspectorSheet
      open={p.open}
      onOpenChange={(next) => {
        if (!next) p.onClose();
      }}
      onOpenChangeComplete={p.onOpenChangeComplete}
      size="md"
      title={`角色设置：${displayName}`}
      {...(p.role.systemKey === 'admin'
        ? {
            eyebrow: <Badge variant="secondary">系统内置</Badge>,
            description: '系统管理员权限不可修改',
          }
        : {})}
      closeDisabled={p.pending}
      finalFocus={p.finalFocus}
      footer={
        <div className="flex items-center justify-between gap-3">
          <p className="text-xs text-muted-foreground">修改将在保存更改后生效。</p>
          <Button variant="outline" disabled={p.pending} onClick={p.onClose}>
            完成
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-6">
        <section className="flex flex-col gap-1.5">
          <Field
            orientation="horizontal"
            data-invalid={Boolean(error)}
            data-disabled={disabled ? true : undefined}
            className="gap-3"
          >
            <FieldLabel htmlFor={`role-name-${key}`} tone="muted" className="w-20 shrink-0">
              角色名称
            </FieldLabel>
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <Input
                ref={field.ref}
                name={field.name}
                onBlur={field.onBlur}
                id={`role-name-${key}`}
                aria-label="角色名称"
                aria-invalid={Boolean(error)}
                aria-describedby={error ? `role-name-error-${key}` : undefined}
                value={name}
                disabled={disabled}
                onChange={(event) => p.onChangeName(p.index, event.target.value)}
                className="min-w-0 flex-1"
              />
              {p.role.systemKey !== 'admin' && p.canManage ? (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`删除角色 ${displayName}`}
                  title={`删除角色 ${displayName}`}
                  disabled={p.pending}
                  onClick={() => p.onDelete(key)}
                >
                  <span className="inline-flex text-muted-foreground group-hover/button:text-danger">
                    <Trash2 />
                  </span>
                </Button>
              ) : null}
            </div>
          </Field>
          {error ? <FieldError id={`role-name-error-${key}`}>{error}</FieldError> : null}
        </section>
        <section className="flex flex-col gap-4 border-t border-line pt-5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-medium text-fg">授权范围</h3>
            {granted.length > 0 ? (
              <span className="text-xs tabular-nums text-muted-foreground">
                {needle
                  ? `显示 ${filteredGranted.length} / ${granted.length} 项`
                  : `共 ${granted.length} 项`}
              </span>
            ) : null}
          </div>
          {granted.length > 6 || scopeQuery.length > 0 ? (
            <SearchInput
              label="筛选授权范围"
              placeholder="筛选已授权功能…"
              value={scopeQuery}
              onChange={setScopeQuery}
            />
          ) : null}
          {granted.length === 0 ? (
            <EmptyState
              variant="idle"
              scale="inline"
              icon={<CheckSquare aria-hidden="true" />}
              title="尚未为该角色勾选功能权限"
              description="在左侧矩阵中勾选功能后，可在此配置授权范围。"
            />
          ) : groupedScopes.length === 0 ? (
            <EmptyState
              variant="filter"
              scale="inline"
              title="没有匹配的授权项"
              description="换个关键词或清空筛选条件。"
              action={
                <Button variant="outline" size="sm" onClick={() => setScopeQuery('')}>
                  清除筛选
                </Button>
              }
            />
          ) : (
            <div className="flex flex-col gap-5">
              {groupedScopes.map((group) => (
                <div key={group.domain} className="flex flex-col">
                  <div className="flex items-center justify-between gap-2 border-b border-line pb-1.5">
                    <h4 className="text-xs font-medium text-muted-foreground">{group.domain}</h4>
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {group.leaves.length}
                    </span>
                  </div>
                  <div className="flex flex-col divide-y divide-line">
                    {group.leaves.map((leaf) => (
                      <div
                        key={leaf.id}
                        className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-2.5"
                      >
                        <div className="min-w-0">
                          <div className="text-sm text-fg">{leaf.label}</div>
                          {leaf.treePath.length > 2 ? (
                            <div className="text-xs text-muted-foreground">
                              {leaf.treePath.slice(1).join(' / ')}
                            </div>
                          ) : null}
                        </div>
                        <ToggleGroup
                          multiple
                          size="sm"
                          variant="outline"
                          className="flex-wrap"
                          aria-label={`${displayName}：${leaf.label} 授权范围`}
                          value={(scopes[indexOfPermission(leaf.id)] ?? EMPTY_SCOPES).filter(
                            (scope) => leaf.scopes.includes(scope),
                          )}
                          disabled={disabled || p.role.systemKey === 'admin'}
                          onValueChange={(next) =>
                            p.onChangeScopes(p.index, leaf, next as AccessScope[])
                          }
                        >
                          {SCOPE_ORDER.filter((scope) => leaf.scopes.includes(scope)).map(
                            (scope) => (
                              <ToggleGroupItem
                                key={scope}
                                value={scope}
                                aria-label={`${SCOPE_LABELS[scope]}范围`}
                              >
                                {SCOPE_LABELS[scope]}
                              </ToggleGroupItem>
                            ),
                          )}
                        </ToggleGroup>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </InspectorSheet>
  );
}
