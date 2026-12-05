import * as S from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import * as RT from '@tanstack/react-table';
import * as I from 'lucide-react';
import * as React from 'react';
import * as RHF from 'react-hook-form';
import { z } from 'zod';
import { ConfirmDialog } from '../components/confirm-dialog.js';
import { DetailInspector, InspectorSection } from '../components/detail-inspector.js';
import * as P from '../components/page.js';
import { SearchInput } from '../components/search-input.js';
import * as St from '../components/states.js';
import { Badge } from '../components/ui/badge.js';
import { Button } from '../components/ui/button.js';
import { Checkbox } from '../components/ui/checkbox.js';
import { Field, FieldError, FieldLabel } from '../components/ui/field.js';
import { Input } from '../components/ui/input.js';
import { defined } from '../components/ui/part-class.js';
import * as T from '../components/ui/table.js';
import { ToggleGroup, ToggleGroupItem } from '../components/ui/toggle-group.js';
import * as A from '../lib/access.js';
import { ApiError, errorMessage, type Role, type RoleMatrix } from '../lib/api.js';
import { useFormBlocker } from '../lib/form.js';
import * as Q from '../lib/queries.js';
import { toastSuccess } from '../lib/toast.js';
import { useZodForm } from '../lib/use-zod-form.js';
import { rolesSearchSchema } from '../routes/-search.js';

const formSchema = z
  .object({
    expectedRevision: S.roleMatrixInputSchema.shape.expectedRevision,
    roles: z.array(
      z.object({
        roleId: z.string().nullable(),
        systemKey: S.systemKeySchema.nullable(),
        name: z.string().trim().pipe(S.roleMatrixInputSchema.shape.roles.element.shape.name),
        scopes: z.custom<S.AccessScope[][]>(() => true),
      }),
    ),
  })
  .superRefine(({ roles }, ctx) => {
    const seen = new Map<string, number[]>();
    for (const [i, r] of roles.entries()) seen.set(r.name, [...(seen.get(r.name) ?? []), i]);
    for (const idxs of seen.values()) {
      if (idxs.length > 1)
        for (const i of idxs)
          ctx.addIssue({
            code: 'custom',
            path: ['roles', i, 'name'],
            message: '角色名称不能重复。',
          });
    }
  });

type FormValues = z.input<typeof formSchema>;
type FormRole = FormValues['roles'][number];
type RoleField = RHF.FieldArrayWithId<FormValues, 'roles'>;
type Baseline = ReadonlyMap<string, RHF.DeepPartial<FormRole>>;
type ScopePath = `roles.${number}.scopes.${number}`;
type Recent = { roleName: string; label: string; action: string };
type MatrixRow =
  | { kind: 'group'; id: string; group: A.PermissionTreeGroup; children: MatrixRow[] }
  | { kind: 'leaf'; id: string; leaf: S.PermissionDefinition };
type Modal =
  | null
  | { kind: 'reload' }
  | { kind: 'delete'; key: string }
  | { kind: 'save'; count: number };
type Actions = {
  open: (k: string, el: HTMLElement | null) => void;
  leaf: (i: number, l: S.PermissionDefinition) => void;
  group: (i: number, g: A.PermissionTreeGroup) => void;
  name: (i: number, n: string) => void;
  scopes: (i: number, l: S.PermissionDefinition, s: S.AccessScope[]) => void;
};
type MatrixCtx = {
  control: RHF.Control<FormValues>;
  baseline: Baseline;
  perms: readonly S.PermissionDefinition[];
  tree: A.PermissionTreeGroup[];
  canManage: boolean;
  pending: boolean;
  searching: boolean;
  act: React.RefObject<Actions>;
};

const Ctx = React.createContext<MatrixCtx | null>(null);
const useCtx = () => {
  const c = React.useContext(Ctx);
  if (!c) throw new Error('missing MatrixCtx');
  return c;
};
const permIdx = new Map<string, number>(S.PERMISSION_IDS.map((id, i) => [id, i]));
const idxOf = (id: string) => {
  const i = permIdx.get(id);
  if (i === undefined) throw new Error(`未知权限 ${id}`);
  return i;
};
const features = RT.tableFeatures({
  rowExpandingFeature: RT.rowExpandingFeature,
  expandedRowModel: RT.createExpandedRowModel(),
});
const COLS = [{ id: 'permission' }];
const NO_PERMS: S.PermissionDefinition[] = [];
const NO_SCOPES: S.AccessScope[] = [];
const CHANGE_LABELS = { added: '新增', removed: '撤销', scopes: '范围调整' } as const;
const SEARCH_TIP = '搜索期间自动展开匹配路径，清空搜索后可恢复折叠';
const EXPAND_BTNS = [
  ['全部展开', true],
  ['全部收起', false],
] as const;
const CONFLICT_MSG =
  '角色矩阵已在其他窗口更新。当前草稿已保留，保存时会再次校验版本；重新加载会放弃草稿。';

const treeRows = (gs: readonly A.PermissionTreeGroup[]): MatrixRow[] =>
  gs.map((group) => ({
    kind: 'group',
    id: group.key,
    group,
    children: [
      ...group.leaves.map((leaf): MatrixRow => ({ kind: 'leaf', id: leaf.id, leaf })),
      ...treeRows(group.children),
    ],
  }));
const sortScopes = (sc: readonly S.AccessScope[]) => A.SCOPE_ORDER.filter((s) => sc.includes(s));
const roleKey = (r: RoleField) => r.roleId ?? r.id;
const displayOf = (n: string) => n.trim() || '未命名角色';
const savedName = (id: string | null, b: Baseline) => (id === null ? undefined : b.get(id)?.name);
const diffKind = (
  b: Baseline,
  roleId: string | null,
  pi: number,
  after: readonly (S.AccessScope | undefined)[],
) => {
  const before = (roleId === null ? undefined : b.get(roleId)?.scopes?.[pi]) ?? NO_SCOPES;
  if (before.length === after.length && before.every((s) => after.includes(s))) return null;
  return before.length === 0 ? 'added' : after.length === 0 ? 'removed' : 'scopes';
};
const matrixValues = (m: RoleMatrix): FormValues => ({
  expectedRevision: m.revision,
  roles: m.roles.map((r) => ({
    roleId: r.id,
    name: r.name,
    systemKey: r.systemKey,
    scopes: S.PERMISSION_IDS.map((id) =>
      sortScopes(r.grants.filter((g) => g.permissionId === id).map((g) => g.scope)),
    ),
  })),
});
const countChanged = (
  roles: readonly FormRole[],
  b: Baseline,
  perms: readonly S.PermissionDefinition[],
) =>
  roles.reduce(
    (n, r) =>
      n +
      perms.filter((l) => diffKind(b, r.roleId, idxOf(l.id), r.scopes[idxOf(l.id)] ?? NO_SCOPES))
        .length,
    0,
  );
const findGroup = (
  gs: readonly A.PermissionTreeGroup[],
  key: string,
): A.PermissionTreeGroup | undefined => {
  for (const g of gs) {
    if (g.key === key) return g;
    const hit = findGroup(g.children, key);
    if (hit) return hit;
  }
  return undefined;
};

function useRoleName(i: number, roleId: string | null) {
  const { control, baseline } = useCtx();
  const path = `roles.${i}.name` as const;
  const name = RHF.useWatch({ control, name: path, exact: true });
  const { errors } = RHF.useFormState({ control, name: path, exact: true });
  const msg = errors.roles?.[i]?.name?.message;
  const error = msg === '请输入角色名称' ? '角色名称不能为空。' : msg;
  const saved = savedName(roleId, baseline);
  return { name, error, displayName: displayOf(error && saved !== undefined ? saved : name) };
}

// 单元格不订阅 errors：RHF exact 订阅仍匹配父路径广播，父级 trigger 会唤醒全部 556 个格子。
function useRoleDisplayName(i: number, roleId: string | null) {
  const { control, baseline } = useCtx();
  const name = RHF.useWatch({ control, name: `roles.${i}.name` as const, exact: true });
  const saved = savedName(roleId, baseline);
  return displayOf(name.trim() === '' && saved !== undefined ? saved : name);
}

export function RolesPage() {
  const me = useQuery(Q.meQuery);
  const matrix = useQuery(Q.roleMatrixQuery);
  const catalog = useQuery(Q.permissionCatalogQuery);
  const save = Q.useSaveRoleMatrix();
  const canManage = A.can(me.data, 'roles.manage');
  const navigate = useNavigate();
  const search = rolesSearchSchema.parse(useSearch({ strict: false }) ?? {});
  const form = useZodForm(formSchema, {
    defaultValues: { expectedRevision: 0, roles: [] },
    mode: 'onChange',
    shouldUnregister: false,
  });
  const { control, getValues, setValue, reset, trigger } = form;
  const { fields, append, remove } = RHF.useFieldArray({ control, name: 'roles' });
  const { isDirty: dirty, isSubmitting, defaultValues } = RHF.useFormState({ control });
  const pending = save.isPending || isSubmitting;
  const baseline = React.useMemo<Baseline>(
    () =>
      new Map(
        (defaultValues?.roles ?? []).flatMap((r) => (r?.roleId == null ? [] : [[r.roleId, r]])),
      ),
    [defaultValues],
  );
  const adminGrants = React.useRef<Role['grants']>([]);
  const loadedRev = React.useRef<number | null>(null);
  const recentAction = React.useRef<Recent | null>(null);
  const settingsTrigger = React.useRef<HTMLElement | null>(null);
  const newRoleBtn = React.useRef<HTMLButtonElement | null>(null);
  const lastModal = React.useRef<Exclude<Modal, null>>({ kind: 'reload' });
  const [expanded, setExpanded] = React.useState<RT.ExpandedState>(true);
  const [conflict, setConflict] = React.useState<string | null>(null);
  const [reloadError, setReloadError] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [modal, setModal] = React.useState<Modal>(null);
  const [addingRole, setAddingRole] = React.useState(false);
  if (modal) lastModal.current = modal;

  const query = search.q ?? '';
  const perms = catalog.data?.permissions ?? NO_PERMS;
  const tree = React.useMemo(() => A.buildPermissionTree(perms), [perms]);
  const visibleTree = React.useMemo(() => A.filterPermissionTree(tree, query), [tree, query]);
  const rows = React.useMemo(() => treeRows(visibleTree), [visibleTree]);
  const searching = query.trim().length > 0;
  const table = RT.useTable<typeof features, MatrixRow>({
    features,
    columns: COLS,
    data: rows,
    getRowId: (r) => r.id,
    getSubRows: (r) => (r.kind === 'group' ? r.children : undefined),
    state: { expanded: searching ? true : expanded },
    onExpandedChange: setExpanded,
    autoResetExpanded: false,
  });

  const resetMatrix = (d: RoleMatrix) => {
    adminGrants.current = d.roles.find((r) => r.systemKey === 'admin')?.grants ?? [];
    loadedRev.current = d.revision;
    recentAction.current = null;
    reset(matrixValues(d));
    setConflict(null);
  };
  const patchSearch = (p: { role?: string | undefined; q?: string | undefined }, replace = true) =>
    void navigate({ to: '/roles', search: (prev) => ({ ...prev, ...p }), replace });
  const applyScopes = (
    ri: number,
    label: string,
    action: string,
    updates: [number, S.AccessScope[]][],
  ) => {
    recentAction.current = { roleName: displayOf(getValues(`roles.${ri}.name`)), label, action };
    for (const [pi, sc] of updates) setValue(`roles.${ri}.scopes.${pi}`, sc, { shouldDirty: true });
    setConflict(null);
    setError(null);
  };

  const actions: Actions = {
    open(k, el) {
      settingsTrigger.current = el;
      patchSearch({ role: k }, false);
    },
    leaf(ri, leaf) {
      const pi = idxOf(leaf.id);
      const on = getValues(`roles.${ri}.scopes.${pi}`).length > 0;
      applyScopes(ri, leaf.label, on ? '撤销' : '授权', [
        [pi, on || !leaf.scopes[0] ? [] : [leaf.scopes[0]]],
      ]);
    },
    group(ri, group) {
      if (searching) return;
      const ids = A.groupLeafIds(group);
      const on = ids.every((id) => getValues(`roles.${ri}.scopes.${idxOf(id)}`).length > 0);
      const updates = ids.flatMap((id): [number, S.AccessScope[]][] => {
        const pi = idxOf(id);
        const fb = perms.find((l) => l.id === id)?.scopes[0];
        return on
          ? [[pi, []]]
          : getValues(`roles.${ri}.scopes.${pi}`).length === 0 && fb
            ? [[pi, [fb]]]
            : [];
      });
      applyScopes(ri, group.label, on ? '撤销' : '授权', updates);
    },
    name(i, n) {
      setValue(`roles.${i}.name`, n, { shouldDirty: true });
      void trigger('roles');
      setConflict(null);
      setError(null);
    },
    scopes(ri, leaf, next) {
      const sc = sortScopes(next.filter((s) => leaf.scopes.includes(s)));
      applyScopes(ri, leaf.label, sc.length ? '范围调整' : '撤销', [[idxOf(leaf.id), sc]]);
    },
  };
  const actRef = React.useRef(actions);
  actRef.current = actions;
  const resetRef = React.useRef(resetMatrix);
  resetRef.current = resetMatrix;

  React.useEffect(() => {
    const d = matrix.data;
    if (!d || loadedRev.current === d.revision) return;
    if (dirty) setConflict(CONFLICT_MSG);
    else resetRef.current(d);
  }, [matrix.data, dirty]);

  React.useEffect(() => {
    const last = addingRole ? fields.at(-1) : undefined;
    if (!last) return;
    setAddingRole(false);
    actRef.current.open(roleKey(last), newRoleBtn.current);
  }, [addingRole, fields]);

  const ctx = React.useMemo<MatrixCtx>(
    () => ({ control, baseline, perms, tree, canManage, pending, searching, act: actRef }),
    [control, baseline, perms, tree, canManage, pending, searching],
  );
  const blocker = useFormBlocker(dirty, pending, { ignoreSamePath: true });
  const settingsIndex = fields.findIndex((r) => roleKey(r) === search.role);
  const settingsRole = fields[settingsIndex];

  const submit = form.handleSubmit(async (values) => {
    if (save.isPending) return;
    setError(null);
    const grantsOf = (r: FormRole): S.PermissionGrant[] =>
      r.systemKey === 'admin'
        ? adminGrants.current
        : perms.flatMap((l) =>
            (r.scopes[idxOf(l.id)] ?? NO_SCOPES)
              .filter((s) => l.scopes.includes(s))
              .map((scope) => ({ permissionId: l.id, scope })),
          );
    const parsed = S.roleMatrixInputSchema.safeParse({
      expectedRevision: values.expectedRevision,
      roles: values.roles.map((r) => ({
        ...(r.roleId === null ? {} : { id: r.roleId }),
        name: r.name,
        grants: grantsOf(r),
      })),
    });
    if (!parsed.success) return setError(parsed.error.issues.map((i) => i.message).join('；'));
    try {
      const roles = parsed.data.roles.map(({ id, ...r }) => ({ ...r, ...defined({ id }) }));
      resetMatrix(await save.mutateAsync({ ...parsed.data, roles }));
      toastSuccess('角色矩阵已保存');
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409)
        setConflict(cause.message || '角色矩阵已被其他操作修改。重新加载会放弃当前草稿。');
      else setError(errorMessage(cause));
    }
  });

  const isLoading = matrix.isPending || catalog.isPending;
  const loadErr =
    !isLoading &&
    ((matrix.isError && !matrix.data) || catalog.isError || loadedRev.current === null);
  if (isLoading || loadErr) {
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
            <St.ErrorState
              error={matrix.error ?? catalog.error ?? new Error('角色矩阵不可用')}
              onRetry={retry}
            />
          )}
        </P.PageBody>
      </P.Page>
    );
  }

  const m = modal ?? lastModal.current;
  const clearQ = () => patchSearch({ q: undefined });
  const closeModal = () => {
    setModal(null);
    setReloadError(null);
  };
  const openReload = () => {
    setReloadError(null);
    setModal({ kind: 'reload' });
  };
  const addRole = () => {
    append(
      {
        roleId: null,
        systemKey: null,
        name: `新角色 ${fields.length + 1}`,
        scopes: S.PERMISSION_IDS.map(() => []),
      },
      { shouldFocus: false },
    );
    setAddingRole(true);
    setConflict(null);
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
            const res = await matrix.refetch({ throwOnError: true });
            if (res.data) resetMatrix(res.data);
            setModal(null);
          },
        }
      : m.kind === 'delete'
        ? {
            title: '删除这个角色？',
            description: '保存后该角色及其实例分配会一并移除。系统管理员角色不能删除。',
            finalFocus: () =>
              settingsTrigger.current?.isConnected ? settingsTrigger.current : newRoleBtn.current,
            onConfirm: async () => {
              const idx = fields.findIndex((r) => roleKey(r) === m.key);
              if (idx !== -1) remove(idx);
              void trigger('roles');
              setModal(null);
              setConflict(null);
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
  const openSave = () =>
    setModal({ kind: 'save', count: countChanged(getValues('roles'), baseline, perms) });
  const active =
    settingsRole && modal?.kind !== 'delete' ? { role: settingsRole, index: settingsIndex } : null;

  return (
    <Ctx.Provider value={ctx}>
      <P.Page>
        <P.PageTopbar>
          <P.PageHeader
            title="角色"
            className="shrink-0"
            actions={
              canManage ? (
                <>
                  <Button ref={newRoleBtn} variant="outline" disabled={pending} onClick={addRole}>
                    <I.Plus data-icon="inline-start" /> 新建角色
                  </Button>
                  <SaveButton dirty={dirty} onSubmit={openSave} />
                </>
              ) : null
            }
          />
          <P.PageToolbar className="shrink-0">
            <SearchInput
              label="搜索权限"
              placeholder="搜索功能或权限…"
              value={query}
              onChange={(q) => patchSearch({ q: q || undefined })}
              className="w-56 min-w-0"
            />
            <div className="flex items-center gap-2">
              {EXPAND_BTNS.map(([label, open]) => (
                <Button
                  key={label}
                  variant="outline"
                  size="sm"
                  disabled={searching}
                  title={searching ? SEARCH_TIP : undefined}
                  onClick={() => table.toggleAllRowsExpanded(open)}
                >
                  {label}
                </Button>
              ))}
            </div>
            <MatrixFeedback recentAction={recentAction} />
          </P.PageToolbar>
        </P.PageTopbar>
        <P.PageBody className="overflow-hidden">
          {conflict && (
            <P.PageNote
              tone="danger"
              title="保存冲突"
              description={conflict}
              action={
                <Button variant="outline" size="sm" disabled={pending} onClick={openReload}>
                  <I.RotateCcw data-icon="inline-start" /> 重新加载
                </Button>
              }
            />
          )}
          {error && <FieldError>{error}</FieldError>}
          {!canManage && (
            <p className="text-sm text-muted-foreground">
              当前角色只有查看权限；修改角色矩阵需要 roles.manage。
            </p>
          )}
          {searching && visibleTree.length === 0 ? (
            <St.EmptyState
              variant="filter"
              scale="section"
              title="没有匹配的权限项"
              activeFilters={[{ key: 'q', label: '关键词', value: query.trim(), onRemove: clearQ }]}
              action={
                <Button variant="outline" size="sm" onClick={clearQ}>
                  清除搜索
                </Button>
              }
            />
          ) : (
            <PermissionMatrix rows={table.getRowModel().rows} fields={fields} />
          )}
        </P.PageBody>
        <RoleSettings
          active={active}
          triggerRef={settingsTrigger}
          onClose={() => patchSearch({ role: undefined })}
          onDelete={(key) => setModal({ kind: 'delete', key })}
        />
        <ConfirmDialog open={modal !== null} onClose={closeModal} {...modalProps}>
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
    </Ctx.Provider>
  );
}

function SaveButton({ dirty, onSubmit }: { dirty: boolean; onSubmit: () => void }) {
  const { control, pending } = useCtx();
  const { errors } = RHF.useFormState({ control });
  return (
    <Button
      disabled={!dirty || pending || Boolean(errors.roles)}
      aria-busy={pending}
      onClick={onSubmit}
    >
      <I.Save data-icon="inline-start" /> {pending ? '正在保存…' : '保存更改'}
    </Button>
  );
}

function MatrixFeedback({ recentAction }: { recentAction: React.RefObject<Recent | null> }) {
  const { control, baseline, perms } = useCtx();
  const roles = RHF.useWatch({ control, name: 'roles' });
  const { isDirty } = RHF.useFormState({ control });
  const n = countChanged(roles, baseline, perms);
  const r = n > 0 ? recentAction.current : null;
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

const PermissionMatrix = React.memo(function PermissionMatrix({
  rows,
  fields,
}: {
  rows: RT.Row<typeof features, MatrixRow>[];
  fields: RoleField[];
}) {
  const { searching } = useCtx();
  const tip = searching ? SEARCH_TIP : undefined;
  return (
    <section className="min-h-0 min-w-0 flex-1 overflow-hidden rounded-card ring-1 ring-line [&>[data-slot=table-container]]:h-full [&>[data-slot=table-container]]:overflow-auto">
      <T.Table aria-label="角色权限矩阵">
        <T.TableHeader className="sticky top-0 z-20">
          <T.TableRow>
            <T.TableHead scope="col" bordered className="sticky left-0 z-20 bg-sunken">
              功能
            </T.TableHead>
            {fields.map((role, i) => (
              <RoleHeader key={role.id} role={role} i={i} />
            ))}
          </T.TableRow>
        </T.TableHeader>
        <T.TableBody>
          {rows.map((row) => {
            const d = row.original;
            const open = row.getIsExpanded();
            const px = d.kind === 'group' ? row.depth * 16 : (row.depth - 1) * 16 + 32;
            const headCls = `sticky left-0 z-10 h-10 bg-surface text-sm text-fg ${d.kind === 'group' ? 'font-medium' : 'font-normal'}`;
            return (
              <T.TableRow
                key={row.id}
                hover="none"
                data-group={d.kind === 'group' ? d.group.key : undefined}
                data-permission={d.kind === 'leaf' ? d.leaf.id : undefined}
              >
                <T.TableHead scope="row" bordered className={headCls}>
                  <div
                    className="flex items-center pl-(--tree-indent)"
                    style={{ '--tree-indent': `${px}px` } as React.CSSProperties}
                  >
                    {d.kind === 'group' ? (
                      <>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`${open ? '收起' : '展开'} ${d.group.label}`}
                          aria-expanded={open}
                          disabled={searching}
                          title={tip}
                          onClick={() => row.toggleExpanded()}
                        >
                          {open ? <I.ChevronDown /> : <I.ChevronRight />}
                        </Button>
                        <span className="pl-1">{d.group.label}</span>
                      </>
                    ) : (
                      d.leaf.label
                    )}
                  </div>
                </T.TableHead>
                {fields.map((role, i) =>
                  d.kind === 'leaf' ? (
                    <LeafCell key={role.id} role={role} i={i} leaf={d.leaf} />
                  ) : (
                    <GroupCell
                      key={role.id}
                      role={role}
                      i={i}
                      group={d.group}
                      aggregate={row.depth === 0 || !open || searching}
                    />
                  ),
                )}
              </T.TableRow>
            );
          })}
        </T.TableBody>
      </T.Table>
    </section>
  );
});

function RoleHeader({ role, i }: { role: RoleField; i: number }) {
  const { pending, act } = useCtx();
  const { displayName, error } = useRoleName(i, role.roleId);
  return (
    <T.TableHead scope="col" className="min-w-32 bg-sunken text-center align-middle">
      <div className="flex flex-col items-center gap-0.5">
        <div className="flex items-center gap-1">
          <span className="max-w-40 truncate font-medium text-fg">{displayName}</span>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`设置角色 ${displayName}`}
            title={`打开角色设置：${displayName}`}
            disabled={pending}
            onClick={(e) => act.current.open(roleKey(role), e.currentTarget)}
          >
            <I.Settings />
          </Button>
        </div>
        {error && <span className="text-sm font-normal text-danger">{error}</span>}
      </div>
    </T.TableHead>
  );
}

const cell = (
  aria: string,
  checked: boolean,
  disabled: boolean,
  tip: string | undefined,
  onToggle: () => void,
  opt?: { indeterminate?: boolean; ref?: (el: HTMLElement | null) => void; onBlur?: () => void },
) => (
  <T.TableCell
    data-changed={tip !== undefined}
    title={tip}
    className={tip ? 'relative bg-selected text-center' : 'bg-surface text-center'}
  >
    {tip && (
      <span
        aria-hidden="true"
        className="pointer-events-none absolute top-1 right-1 size-1.5 rounded-full bg-fg"
      />
    )}
    <div className="flex justify-center">
      <Checkbox
        {...opt}
        aria-label={aria}
        aria-description={tip}
        checked={checked}
        indeterminate={opt?.indeterminate ?? false}
        disabled={disabled}
        onCheckedChange={onToggle}
      />
    </div>
  </T.TableCell>
);

const LeafCell = React.memo(function LeafCell({
  role,
  i,
  leaf,
}: {
  role: RoleField;
  i: number;
  leaf: S.PermissionDefinition;
}) {
  const { control, baseline, canManage, pending, act } = useCtx();
  const pi = idxOf(leaf.id);
  const { field } = RHF.useController({ control, name: `roles.${i}.scopes.${pi}` });
  const name = useRoleDisplayName(i, role.roleId);
  const kind = diffKind(baseline, role.roleId, pi, field.value);
  const tip = kind ? `${name}：${leaf.label} 未保存，${CHANGE_LABELS[kind]}` : undefined;
  return cell(
    `${name}：${leaf.label}`,
    field.value.length > 0,
    !canManage || pending || role.systemKey === 'admin',
    tip,
    () => act.current.leaf(i, leaf),
    { ref: field.ref, onBlur: field.onBlur },
  );
});

const GroupCell = React.memo(function GroupCell({
  role,
  i,
  group,
  aggregate,
}: {
  role: RoleField;
  i: number;
  group: A.PermissionTreeGroup;
  aggregate: boolean;
}) {
  const { control, baseline, tree, canManage, pending, searching, act } = useCtx();
  const full = findGroup(tree, group.key) ?? group;
  const ids = React.useMemo(() => A.groupLeafIds(full), [full]);
  const names = React.useMemo(
    () => ids.map((id): ScopePath => `roles.${i}.scopes.${idxOf(id)}`),
    [ids, i],
  );
  const scopes = RHF.useWatch({ control, name: names, exact: true });
  const name = useRoleDisplayName(i, role.roleId);
  const vis = A.groupLeafIds(group);
  const granted = vis.filter((id) => (scopes[ids.indexOf(id)]?.length ?? 0) > 0).length;
  const delta = ids.filter((id, pos) =>
    diffKind(baseline, role.roleId, idxOf(id), scopes[pos] ?? NO_SCOPES),
  ).length;
  const tip =
    aggregate && delta > 0 ? `${name}：${group.label} 未保存：本组 ${delta} 项权限变化` : undefined;
  return cell(
    `${name}：${group.label}`,
    vis.length > 0 && granted === vis.length,
    !canManage || pending || role.systemKey === 'admin' || searching,
    tip,
    () => act.current.group(i, full),
    { indeterminate: granted > 0 && granted < vis.length },
  );
});

function RoleSettings({
  active,
  triggerRef,
  onClose,
  onDelete,
}: {
  active: { role: RoleField; index: number } | null;
  triggerRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  onDelete: (key: string) => void;
}) {
  const { control, baseline, pending } = useCtx();
  const watched = RHF.useWatch({
    control,
    name: `roles.${active ? active.index : 0}.name` as const,
    exact: true,
    disabled: !active,
  });
  return (
    <DetailInspector
      item={active}
      onClose={onClose}
      triggerRef={triggerRef}
      size="md"
      closeDisabled={pending}
      title={(c) => {
        const raw = watched ?? c.role.name;
        const saved = savedName(c.role.roleId, baseline);
        return `角色设置：${displayOf(raw.trim() === '' && saved !== undefined ? saved : raw)}`;
      }}
      eyebrow={(c) =>
        c.role.systemKey === 'admin' ? <Badge variant="secondary">系统内置</Badge> : undefined
      }
      description={(c) => (c.role.systemKey === 'admin' ? '系统管理员权限不可修改' : undefined)}
      footer={
        <div className="flex items-center justify-between gap-3">
          <p className="text-xs text-muted-foreground">修改将在保存更改后生效。</p>
          <Button variant="outline" disabled={pending} onClick={onClose}>
            完成
          </Button>
        </div>
      }
    >
      {(c) => <RoleSettingsBody key={c.role.id} role={c.role} i={c.index} onDelete={onDelete} />}
    </DetailInspector>
  );
}

function RoleSettingsBody({
  role,
  i,
  onDelete,
}: {
  role: RoleField;
  i: number;
  onDelete: (key: string) => void;
}) {
  const { control, perms, canManage, pending, act } = useCtx();
  const { field } = RHF.useController({ control, name: `roles.${i}.name` });
  const { name, displayName, error } = useRoleName(i, role.roleId);
  const scopes = RHF.useWatch({ control, name: `roles.${i}.scopes`, exact: false });
  const [scopeQuery, setScopeQuery] = React.useState('');
  const needle = scopeQuery.trim().toLowerCase();
  const { granted, filtered, domains } = React.useMemo(() => {
    const g = perms.filter((l) => (scopes[idxOf(l.id)]?.length ?? 0) > 0);
    const f = needle
      ? g.filter((l) => `${l.label} ${l.id} ${l.treePath.join(' ')}`.toLowerCase().includes(needle))
      : g;
    return {
      granted: g,
      filtered: f,
      domains: [...new Set(f.map((l) => l.treePath[0] ?? '其他'))].map(
        (d) => [d, f.filter((l) => (l.treePath[0] ?? '其他') === d)] as const,
      ),
    };
  }, [perms, scopes, needle]);
  const disabled = !canManage || pending;
  const key = roleKey(role);
  const nameId = `role-name-${key}`;
  const errId = `role-name-error-${key}`;
  const delLabel = `删除角色 ${displayName}`;
  const badge =
    granted.length > 0 ? (
      <span className="text-xs tabular-nums text-muted-foreground">
        {needle ? `显示 ${filtered.length} / ${granted.length} 项` : `共 ${granted.length} 项`}
      </span>
    ) : undefined;
  const emptySpec =
    granted.length === 0
      ? {
          variant: 'idle' as const,
          icon: <I.CheckSquare className="size-4" aria-hidden="true" />,
          title: '尚未为该角色勾选功能权限',
          description: '在左侧矩阵中勾选功能后，可在此配置授权范围。',
        }
      : domains.length === 0
        ? {
            variant: 'filter' as const,
            title: '没有匹配的授权项',
            description: '换个关键词或清空筛选条件。',
            action: (
              <Button variant="outline" size="sm" onClick={() => setScopeQuery('')}>
                清除筛选
              </Button>
            ),
          }
        : null;

  return (
    <>
      <section className="flex flex-col gap-1.5">
        <Field
          orientation="horizontal"
          data-invalid={Boolean(error)}
          data-disabled={disabled || undefined}
          className="gap-3"
        >
          <FieldLabel htmlFor={nameId} tone="muted" className="w-20 shrink-0">
            角色名称
          </FieldLabel>
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <Input
              {...field}
              id={nameId}
              aria-label="角色名称"
              aria-invalid={Boolean(error)}
              aria-describedby={error ? errId : undefined}
              value={name}
              disabled={disabled}
              onChange={(e) => act.current.name(i, e.target.value)}
              className="min-w-0 flex-1"
            />
            {role.systemKey !== 'admin' && canManage && (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={delLabel}
                title={delLabel}
                disabled={pending}
                onClick={() => onDelete(key)}
              >
                <span className="inline-flex text-muted-foreground group-hover/button:text-danger">
                  <I.Trash2 />
                </span>
              </Button>
            )}
          </div>
        </Field>
        {error && <FieldError id={errId}>{error}</FieldError>}
      </section>
      <InspectorSection title="授权范围" badge={badge}>
        {(granted.length > 6 || scopeQuery.length > 0) && (
          <SearchInput
            label="筛选授权范围"
            placeholder="筛选已授权功能…"
            value={scopeQuery}
            onChange={setScopeQuery}
          />
        )}
        {emptySpec ? (
          <St.EmptyState scale="inline" {...emptySpec} />
        ) : (
          <div className="flex flex-col gap-5">
            {domains.map(([domain, leaves]) => (
              <div key={domain} className="flex flex-col">
                <div className="flex items-center justify-between gap-2 border-b border-line pb-1.5">
                  <h4 className="text-xs font-medium text-muted-foreground">{domain}</h4>
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {leaves.length}
                  </span>
                </div>
                <div className="flex flex-col divide-y divide-line">
                  {leaves.map((leaf) => (
                    <div
                      key={leaf.id}
                      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-2.5"
                    >
                      <div className="min-w-0">
                        <div className="text-sm text-fg">{leaf.label}</div>
                        {leaf.treePath.length > 2 && (
                          <div className="text-xs text-muted-foreground">
                            {leaf.treePath.slice(1).join(' / ')}
                          </div>
                        )}
                      </div>
                      <ToggleGroup
                        multiple
                        size="sm"
                        variant="outline"
                        className="flex-wrap"
                        aria-label={`${displayName}：${leaf.label} 授权范围`}
                        value={(scopes[idxOf(leaf.id)] ?? NO_SCOPES).filter((s) =>
                          leaf.scopes.includes(s),
                        )}
                        disabled={disabled || role.systemKey === 'admin'}
                        onValueChange={(n) => act.current.scopes(i, leaf, n as S.AccessScope[])}
                      >
                        {A.SCOPE_ORDER.filter((s) => leaf.scopes.includes(s)).map((s) => (
                          <ToggleGroupItem
                            key={s}
                            value={s}
                            aria-label={`${A.SCOPE_LABELS[s]}范围`}
                          >
                            {A.SCOPE_LABELS[s]}
                          </ToggleGroupItem>
                        ))}
                      </ToggleGroup>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </InspectorSection>
    </>
  );
}
