import { PERMISSION_IDS, roleMatrixInputSchema } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import * as I from 'lucide-react';
import * as React from 'react';
import * as RHF from 'react-hook-form';

import { ConfirmDialog } from '../components/confirm-dialog.js';
import * as P from '../components/page.js';
import { SearchInput } from '../components/search-input.js';
import * as St from '../components/states.js';
import { Button } from '../components/ui/button.js';
import { FieldError } from '../components/ui/field.js';
import { defined } from '../components/ui/part-class.js';
import { SCOPE_ORDER } from '../lib/access-scopes.js';
import * as A from '../lib/access.js';
import type { AccessScope, PermissionDefinition } from '../lib/api.js';
import { ApiError, errorMessage, type Role, type RoleMatrix } from '../lib/api.js';
import { useTriggerFocus } from '../lib/dialog-guard.js';
import { useFormBlocker } from '../lib/form.js';
import * as Q from '../lib/queries.js';
import { toastSuccess } from '../lib/toast.js';
import { useZodForm } from '../lib/use-zod-form.js';
import { rolesSearchSchema } from '../routes/-search.js';
import {
  type Actions,
  type Baseline,
  diffKind,
  displayOf,
  type FlatRow,
  type FormRole,
  formSchema,
  type FormValues,
  idxOf,
  MatrixContext,
  type MatrixCtx,
  NO_SCOPES,
  oBtn,
  roleKey,
  SEARCH_TIP,
  useMatrixCtx,
} from './roles/model.js';
import { PermissionMatrix } from './roles/permission-matrix.js';
import { RoleSettings } from './roles/role-settings.js';

type Recent = { roleName: string; label: string; action: string };
type Modal = { kind: 'reload' } | { kind: 'delete'; key: string } | { kind: 'save'; count: number };

const CONFLICT_MSG = '角色矩阵已在其他窗口更新。当前草稿已保留，保存时会再次校验版本；重新加载会放弃草稿。';

const collectIds = (gs: readonly A.PermissionTreeGroup[]): string[] =>
  gs.flatMap((g) => [g.key, ...collectIds(g.children)]);
const flattenTree = (
  gs: readonly A.PermissionTreeGroup[],
  exp: Record<string, boolean>,
  s: boolean,
  depth = 0,
): FlatRow[] =>
  gs.flatMap((group) => {
    const open = s || (exp[group.key] ?? true);
    const head: FlatRow = { kind: 'group', id: group.key, depth, group, open };
    return open
      ? [
          head,
          ...group.leaves.map((leaf): FlatRow => ({ kind: 'leaf', id: leaf.id, depth: depth + 1, leaf })),
          ...flattenTree(group.children, exp, s, depth + 1),
        ]
      : [head];
  });
const sortScopes = (sc: readonly AccessScope[]) => SCOPE_ORDER.filter((s) => sc.includes(s));
const matrixValues = (m: RoleMatrix): FormValues => ({
  expectedRevision: m.revision,
  roles: m.roles.map((r) => ({
    roleId: r.id,
    name: r.name,
    systemKey: r.systemKey,
    scopes: PERMISSION_IDS.map((id) => sortScopes(r.grants.filter((g) => g.permissionId === id).map((g) => g.scope))),
  })),
});
const countChanged = (roles: readonly FormRole[], b: Baseline, perms: readonly PermissionDefinition[]) =>
  roles.reduce(
    (n, r) => n + perms.filter((l) => diffKind(b, r.roleId, idxOf(l.id), r.scopes[idxOf(l.id)] ?? NO_SCOPES)).length,
    0,
  );

export function RolesPage() {
  const me = useQuery(Q.meQuery);
  const matrix = useQuery(Q.roleMatrixQuery);
  const catalog = useQuery(Q.permissionCatalogQuery);
  const canManage = A.can(me.data, 'roles.manage');
  const isLoading = matrix.isPending || catalog.isPending;
  if (isLoading || (matrix.isError && !matrix.data) || catalog.isError || !matrix.data || !catalog.data) {
    const retry = () => {
      void matrix.refetch();
      void catalog.refetch();
    };
    return (
      <P.Page>
        <P.PageTopbar>
          <P.PageHeader title="角色" />
        </P.PageTopbar>
        <P.PageBody>
          {isLoading ? (
            <St.LoadingState rows={5} />
          ) : (
            <St.ErrorState error={matrix.error ?? catalog.error ?? new Error('角色矩阵不可用')} onRetry={retry} />
          )}
        </P.PageBody>
      </P.Page>
    );
  }
  return (
    <RolesMatrixEditor
      initialMatrix={matrix.data}
      matrixData={matrix.data}
      refetchMatrix={() => matrix.refetch({ throwOnError: true })}
      perms={catalog.data.permissions}
      canManage={canManage}
    />
  );
}

function RolesMatrixEditor({
  initialMatrix,
  matrixData,
  refetchMatrix,
  perms,
  canManage,
}: {
  initialMatrix: RoleMatrix;
  matrixData: RoleMatrix;
  refetchMatrix: () => Promise<{ data?: RoleMatrix | undefined }>;
  perms: readonly PermissionDefinition[];
  canManage: boolean;
}) {
  const save = Q.useSaveRoleMatrix();
  const navigate = useNavigate();
  const search = rolesSearchSchema.parse(useSearch({ strict: false }) ?? {});
  const form = useZodForm(formSchema, {
    defaultValues: matrixValues(initialMatrix),
    mode: 'onChange',
    shouldUnregister: false,
  });
  const { control, getValues, setValue, reset, trigger } = form;
  const { fields, append, remove } = RHF.useFieldArray({ control, name: 'roles' });
  const { isDirty: dirty, isSubmitting, defaultValues } = RHF.useFormState({ control });
  const pending = save.isPending || isSubmitting;
  const baseline = React.useMemo<Baseline>(
    () => new Map((defaultValues?.roles ?? []).flatMap((r) => (r?.roleId == null ? [] : [[r.roleId, r]]))),
    [defaultValues],
  );
  const loadedRev = defaultValues?.expectedRevision ?? initialMatrix.revision;
  const adminGrants = React.useRef<Role['grants']>(
    initialMatrix.roles.find((r) => r.systemKey === 'admin')?.grants ?? [],
  );
  const recentAction = React.useRef<Recent | null>(null);
  const newRoleBtn = React.useRef<HTMLButtonElement | null>(null);
  const pendingNewRole = React.useRef(false);
  const settingsFocus = useTriggerFocus(newRoleBtn);
  const [expanded, setExpanded] = React.useState<Record<string, boolean>>({});
  const [saveConflict, setSaveConflict] = React.useState<string | null>(null);
  const [reloadError, setReloadError] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [modal, setModal] = React.useState<{ open: boolean; data: Modal }>({ open: false, data: { kind: 'reload' } });

  const query = search.q ?? '';
  const tree = React.useMemo(() => A.buildPermissionTree(perms), [perms]);
  const visibleTree = React.useMemo(() => A.filterPermissionTree(tree, query), [tree, query]);
  const searching = query.trim().length > 0;
  const flatRows = React.useMemo(
    () => flattenTree(visibleTree, expanded, searching),
    [visibleTree, expanded, searching],
  );
  const toggleRow = React.useCallback((id: string) => setExpanded((p) => ({ ...p, [id]: !(p[id] ?? true) })), []);

  const resetMatrix = (d: RoleMatrix) => {
    adminGrants.current = d.roles.find((r) => r.systemKey === 'admin')?.grants ?? [];
    recentAction.current = null;
    reset(matrixValues(d));
    setSaveConflict(null);
  };
  const syncMatrix = React.useEffectEvent((d: RoleMatrix) => {
    adminGrants.current = d.roles.find((r) => r.systemKey === 'admin')?.grants ?? [];
    recentAction.current = null;
    reset(matrixValues(d));
  });
  const patchSearch = (p: { role?: string | undefined; q?: string | undefined }, replace = true) =>
    void navigate({ to: '/roles', search: (prev) => ({ ...prev, ...p }), replace });
  const applyScopes = (ri: number, label: string, action: string, updates: [number, AccessScope[]][]) => {
    recentAction.current = { roleName: displayOf(getValues(`roles.${ri}.name`)), label, action };
    for (const [pi, sc] of updates) setValue(`roles.${ri}.scopes.${pi}`, sc, { shouldDirty: true });
    setSaveConflict(null);
    setError(null);
  };

  const actions: Actions = {
    open: (k, el) => {
      settingsFocus.capture(el);
      patchSearch({ role: k }, false);
    },
    leaf: (ri, leaf) => {
      const pi = idxOf(leaf.id);
      const on = getValues(`roles.${ri}.scopes.${pi}`).length > 0;
      applyScopes(ri, leaf.label, on ? '撤销' : '授权', [[pi, on || !leaf.scopes[0] ? [] : [leaf.scopes[0]]]]);
    },
    group: (ri, group) => {
      if (searching) return;
      const ids = A.groupLeafIds(group);
      const on = ids.every((id) => getValues(`roles.${ri}.scopes.${idxOf(id)}`).length > 0);
      const ups = ids.flatMap((id): [number, AccessScope[]][] => {
        const pi = idxOf(id);
        const fb = perms.find((l) => l.id === id)?.scopes[0];
        return on ? [[pi, []]] : !getValues(`roles.${ri}.scopes.${pi}`).length && fb ? [[pi, [fb]]] : [];
      });
      applyScopes(ri, group.label, on ? '撤销' : '授权', ups);
    },
    name: (i, n) => {
      setValue(`roles.${i}.name`, n, { shouldDirty: true });
      void trigger('roles');
      setSaveConflict(null);
      setError(null);
    },
    scopes: (ri, leaf, next) => {
      const sc = sortScopes(next.filter((s) => leaf.scopes.includes(s)));
      applyScopes(ri, leaf.label, sc.length ? '范围调整' : '撤销', [[idxOf(leaf.id), sc]]);
    },
  };
  const actRef = React.useRef(actions);
  React.useLayoutEffect(() => {
    actRef.current = actions;
  });

  React.useEffect(() => {
    if (!dirty && matrixData.revision !== loadedRev) syncMatrix(matrixData);
  }, [matrixData, dirty, loadedRev]);

  React.useEffect(() => {
    if (!pendingNewRole.current) return;
    const last = fields.at(-1);
    if (!last) return;
    pendingNewRole.current = false;
    actRef.current.open(roleKey(last), newRoleBtn.current);
  }, [fields]);

  const ctx = React.useMemo<MatrixCtx>(
    () => ({ control, baseline, perms, tree, canManage, pending, searching, act: actRef }),
    [control, baseline, perms, tree, canManage, pending, searching],
  );
  const blocker = useFormBlocker(dirty, pending, { ignoreSamePath: true });
  const settingsIndex = fields.findIndex((r) => roleKey(r) === search.role);
  const settingsRole = fields[settingsIndex];

  const saveRoles = async (values: FormValues) => {
    if (save.isPending) return;
    setError(null);
    const grantsOf = (r: FormRole) =>
      r.systemKey === 'admin'
        ? adminGrants.current
        : perms.flatMap((l) =>
            (r.scopes[idxOf(l.id)] ?? NO_SCOPES)
              .filter((s) => l.scopes.includes(s))
              .map((scope) => ({ permissionId: l.id, scope })),
          );
    const parsed = roleMatrixInputSchema.safeParse({
      expectedRevision: values.expectedRevision,
      roles: values.roles.map((r) => ({
        ...(r.roleId === null ? {} : { id: r.roleId }),
        name: r.name,
        grants: grantsOf(r),
      })),
    });
    if (!parsed.success) return setError(parsed.error.issues.map((i) => i.message).join('；'));
    try {
      resetMatrix(
        await save.mutateAsync({
          ...parsed.data,
          roles: parsed.data.roles.map(({ id, ...r }) => ({ ...r, ...defined({ id }) })),
        }),
      );
      toastSuccess('角色矩阵已保存');
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409)
        setSaveConflict(cause.message || '角色矩阵已被其他操作修改。重新加载会放弃当前草稿。');
      else setError(errorMessage(cause));
    }
  };
  const submit = () => form.handleSubmit(saveRoles)();

  const conflict = saveConflict ?? (dirty && matrixData.revision !== loadedRev ? CONFLICT_MSG : null);
  const m = modal.data;
  const openModal = (data: Modal) => setModal({ open: true, data });
  const clearQ = () => patchSearch({ q: undefined });
  const addRole = () => {
    pendingNewRole.current = true;
    append(
      { roleId: null, systemKey: null, name: `新角色 ${fields.length + 1}`, scopes: PERMISSION_IDS.map(() => []) },
      { shouldFocus: false },
    );
    setSaveConflict(null);
  };
  const modalProps =
    m.kind === 'reload'
      ? {
          title: '放弃当前草稿并重新加载？',
          description: '重新加载会丢弃本次未保存的修改，并采用服务端最新的角色矩阵。',
          confirmLabel: '重新加载',
          onError: (e: unknown) => setReloadError(errorMessage(e)),
          onConfirm: async () => {
            setError(null);
            setReloadError(null);
            const res = await refetchMatrix();
            if (res.data) resetMatrix(res.data);
            setModal((prev) => ({ ...prev, open: false }));
          },
        }
      : m.kind === 'delete'
        ? {
            title: '删除这个角色？',
            description: '保存后该角色及其实例分配会一并移除。系统管理员角色不能删除。',
            finalFocus: settingsFocus.finalFocus,
            onConfirm: async () => {
              const idx = fields.findIndex((r) => roleKey(r) === m.key);
              if (idx !== -1) remove(idx);
              void trigger('roles');
              setModal((prev) => ({ ...prev, open: false }));
              setSaveConflict(null);
              if (search.role === m.key) patchSearch({ role: undefined });
            },
          }
        : {
            title: '保存角色权限变更？',
            confirmLabel: '保存并生效',
            tone: 'default' as const,
            onConfirm: submit,
            description:
              m.count > 0
                ? `保存后立即对拥有这些角色的所有成员生效；本次共 ${m.count} 项权限变更。`
                : '保存后立即对拥有这些角色的所有成员生效。',
          };
  const active =
    settingsRole && !(modal.open && m.kind === 'delete') ? { role: settingsRole, index: settingsIndex } : null;
  const hdrActions = canManage ? (
    <>
      <Button ref={newRoleBtn} variant="outline" disabled={pending} onClick={addRole}>
        <I.Plus data-icon="inline-start" /> 新建角色
      </Button>
      <SaveButton
        dirty={dirty}
        onSubmit={() => openModal({ kind: 'save', count: countChanged(getValues('roles'), baseline, perms) })}
      />
    </>
  ) : null;
  const reloadBtn = oBtn(
    <>
      <I.RotateCcw data-icon="inline-start" /> 重新加载
    </>,
    () => {
      setReloadError(null);
      openModal({ kind: 'reload' });
    },
    { disabled: pending },
  );
  const expAll = (open: boolean) => setExpanded(Object.fromEntries(collectIds(visibleTree).map((id) => [id, open])));

  return (
    <MatrixContext.Provider value={ctx}>
      <P.Page>
        <P.PageTopbar>
          <P.PageHeader title="角色" className="shrink-0" actions={hdrActions} />
          <P.PageToolbar className="shrink-0">
            <SearchInput
              label="搜索权限"
              placeholder="搜索功能或权限…"
              value={query}
              onChange={(q) => patchSearch({ q: q || undefined })}
              className="w-56 min-w-0"
            />
            <div className="flex items-center gap-2">
              {oBtn('全部展开', () => expAll(true), { disabled: searching, title: searching ? SEARCH_TIP : undefined })}
              {oBtn('全部收起', () => expAll(false), {
                disabled: searching,
                title: searching ? SEARCH_TIP : undefined,
              })}
            </div>
            <MatrixFeedback recentAction={recentAction} />
          </P.PageToolbar>
        </P.PageTopbar>
        <P.PageBody className="overflow-hidden">
          {conflict && <P.PageNote tone="danger" title="保存冲突" description={conflict} action={reloadBtn} />}
          {error && <FieldError>{error}</FieldError>}
          {!canManage && (
            <p className="text-sm text-muted-foreground">当前角色只有查看权限；修改角色矩阵需要 roles.manage。</p>
          )}
          {searching && !visibleTree.length ? (
            <St.EmptyState
              variant="filter"
              scale="section"
              title="没有匹配的权限项"
              activeFilters={[{ key: 'q', label: '关键词', value: query.trim(), onRemove: clearQ }]}
              action={oBtn('清除搜索', clearQ)}
            />
          ) : (
            <PermissionMatrix rows={flatRows} fields={fields} onToggleRow={toggleRow} />
          )}
        </P.PageBody>
        <RoleSettings
          active={active}
          triggerRef={settingsFocus.ref}
          onClose={() => patchSearch({ role: undefined })}
          onDelete={(key) => openModal({ kind: 'delete', key })}
        />
        <ConfirmDialog
          open={modal.open}
          onClose={() => {
            setModal((prev) => ({ ...prev, open: false }));
            setReloadError(null);
          }}
          {...modalProps}
        >
          {m.kind === 'reload' && reloadError ? <FieldError>{reloadError}</FieldError> : null}
        </ConfirmDialog>
        <ConfirmDialog
          open={blocker.status === 'blocked'}
          onClose={() => blocker.reset?.()}
          title="放弃未保存的角色矩阵？"
          description="离开后本次修改不会保存。"
          onConfirm={async () => blocker.proceed()}
        />
      </P.Page>
    </MatrixContext.Provider>
  );
}

function SaveButton(p: { dirty: boolean; onSubmit: () => void }) {
  const { control, pending } = useMatrixCtx();
  const { errors } = RHF.useFormState({ control });
  return (
    <Button disabled={!p.dirty || pending || Boolean(errors.roles)} aria-busy={pending} onClick={p.onSubmit}>
      <I.Save data-icon="inline-start" /> {pending ? '正在保存…' : '保存更改'}
    </Button>
  );
}

function MatrixFeedback(p: { recentAction: React.RefObject<Recent | null> }) {
  const { control, baseline, perms } = useMatrixCtx();
  const roles = RHF.useWatch({ control, name: 'roles' });
  const { isDirty } = RHF.useFormState({ control });
  const n = countChanged(roles, baseline, perms);
  const r = n > 0 ? p.recentAction.current : null;
  return (
    <span className="ml-auto flex items-center gap-3 text-xs text-muted-foreground">
      <span role="status">{r ? `${r.roleName}：${r.label} ${r.action}` : ''}</span>
      {n > 0 && (
        <span role="note" aria-label="未保存权限变更">
          {n} 项权限未保存
        </span>
      )}
      {isDirty && n === 0 && <span>有未保存的更改</span>}
    </span>
  );
}
