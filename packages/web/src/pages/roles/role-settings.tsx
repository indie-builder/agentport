import * as I from 'lucide-react';
import * as React from 'react';
import * as RHF from 'react-hook-form';

import { DetailInspector, InspectorSection } from '../../components/detail-inspector.js';
import { SearchInput } from '../../components/search-input.js';
import * as St from '../../components/states.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { Field, FieldError, FieldLabel } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { ToggleGroup, ToggleGroupItem } from '../../components/ui/toggle-group.js';
import { SCOPE_LABELS, SCOPE_ORDER } from '../../lib/access-scopes.js';
import type { AccessScope, PermissionDefinition } from '../../lib/api.js';
import {
  displayOf,
  idxOf,
  NO_SCOPES,
  oBtn,
  type RC,
  type RoleField,
  roleKey,
  savedName,
  useMatrixCtx,
  useRoleName,
} from './model.js';

export function RoleSettings(p: {
  active: { role: RoleField; index: number } | null;
  triggerRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  onDelete: (k: string) => void;
}) {
  const { control, baseline, pending } = useMatrixCtx();
  const watched = RHF.useWatch({
    control,
    name: `roles.${p.active ? p.active.index : 0}.name` as const,
    exact: true,
    disabled: !p.active,
  });
  const title = (c: { role: RoleField }) => {
    const raw = watched ?? c.role.name;
    const saved = savedName(c.role.roleId, baseline);
    return `角色设置：${displayOf(raw.trim() === '' && saved !== undefined ? saved : raw)}`;
  };
  const footer = (
    <div className="flex items-center justify-between gap-3">
      <p className="text-xs text-muted-foreground">修改将在保存更改后生效。</p>
      <Button variant="outline" disabled={pending} onClick={p.onClose}>
        完成
      </Button>
    </div>
  );
  return (
    <DetailInspector
      item={p.active}
      onClose={p.onClose}
      triggerRef={p.triggerRef}
      size="md"
      closeDisabled={pending}
      title={title}
      footer={footer}
      eyebrow={(c) => (c.role.systemKey === 'admin' ? <Badge variant="secondary">系统内置</Badge> : undefined)}
      description={(c) => (c.role.systemKey === 'admin' ? '系统管理员权限不可修改' : undefined)}
    >
      {(c) => <RoleSettingsBody key={c.role.id} role={c.role} i={c.index} onDelete={p.onDelete} />}
    </DetailInspector>
  );
}

function RoleSettingsBody({ role, i, onDelete }: RC & { onDelete: (key: string) => void }) {
  const { control, perms, canManage, pending, act } = useMatrixCtx();
  const { field } = RHF.useController({ control, name: `roles.${i}.name` });
  const { name, displayName, error } = useRoleName(i, role.roleId);
  const scopes = RHF.useWatch({ control, name: `roles.${i}.scopes`, exact: false });
  const [scopeQuery, setScopeQuery] = React.useState('');
  const needle = scopeQuery.trim().toLowerCase();
  const { granted, filtered, domains } = React.useMemo(() => {
    const g = perms.filter((l) => (scopes[idxOf(l.id)]?.length ?? 0) > 0);
    const f = needle ? g.filter((l) => `${l.label} ${l.id} ${l.treePath.join(' ')}`.toLowerCase().includes(needle)) : g;
    const ds = [...new Set(f.map((l) => l.treePath[0] ?? '其他'))].map(
      (d) => [d, f.filter((l) => (l.treePath[0] ?? '其他') === d)] as const,
    );
    return { granted: g, filtered: f, domains: ds };
  }, [perms, scopes, needle]);
  const disabled = !canManage || pending;
  const key = roleKey(role);
  const [nameId, errId, delLabel] = [`role-name-${key}`, `role-name-error-${key}`, `删除角色 ${displayName}`];
  const emptySpec = !granted.length
    ? {
        variant: 'idle' as const,
        icon: <I.CheckSquare className="size-4" aria-hidden="true" />,
        title: '尚未为该角色勾选功能权限',
        description: '在左侧矩阵中勾选功能后，可在此配置授权范围。',
      }
    : !domains.length
      ? {
          variant: 'filter' as const,
          title: '没有匹配的授权项',
          description: '换个关键词或清空筛选条件。',
          action: oBtn('清除筛选', () => setScopeQuery('')),
        }
      : null;
  const badge = granted.length ? (
    <span className="text-xs tabular-nums text-muted-foreground">
      {needle ? `显示 ${filtered.length} / ${granted.length} 项` : `共 ${granted.length} 项`}
    </span>
  ) : undefined;
  const renderLeaf = (leaf: PermissionDefinition) => {
    const val = (scopes[idxOf(leaf.id)] ?? NO_SCOPES).filter((s) => leaf.scopes.includes(s));
    return (
      <div key={leaf.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-2.5">
        <div className="min-w-0">
          <div className="text-sm text-fg">{leaf.label}</div>
          {leaf.treePath.length > 2 && (
            <div className="text-xs text-muted-foreground">{leaf.treePath.slice(1).join(' / ')}</div>
          )}
        </div>
        <ToggleGroup
          multiple
          size="sm"
          variant="outline"
          className="flex-wrap"
          aria-label={`${displayName}：${leaf.label} 授权范围`}
          value={val}
          disabled={disabled || role.systemKey === 'admin'}
          onValueChange={(n) => act.current.scopes(i, leaf, n as AccessScope[])}
        >
          {SCOPE_ORDER.filter((s) => leaf.scopes.includes(s)).map((s) => (
            <ToggleGroupItem key={s} value={s} aria-label={`${SCOPE_LABELS[s]}范围`}>
              {SCOPE_LABELS[s]}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>
    );
  };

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
          <SearchInput label="筛选授权范围" placeholder="筛选已授权功能…" value={scopeQuery} onChange={setScopeQuery} />
        )}
        {emptySpec ? (
          <St.EmptyState scale="inline" {...emptySpec} />
        ) : (
          <div className="flex flex-col gap-5">
            {domains.map(([domain, leaves]) => (
              <div key={domain} className="flex flex-col">
                <div className="flex items-center justify-between gap-2 border-b border-line pb-1.5">
                  <h4 className="text-xs font-medium text-muted-foreground">{domain}</h4>
                  <span className="text-xs tabular-nums text-muted-foreground">{leaves.length}</span>
                </div>
                <div className="flex flex-col divide-y divide-line">{leaves.map(renderLeaf)}</div>
              </div>
            ))}
          </div>
        )}
      </InspectorSection>
    </>
  );
}
