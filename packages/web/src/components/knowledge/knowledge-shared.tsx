import { type KnowledgeDocument, knowledgeDocumentStatusSchema } from '@agentport/shared';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { Toolbar, ToolbarButton } from '@ui-sdk/react/toolbar';
import { ChevronRight, type LucideIcon } from 'lucide-react';
import {
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
  useEffect,
  useState,
} from 'react';
import type {
  KnowledgeContentKind,
  KnowledgeDocumentVersion,
  KnowledgeFolder,
  KnowledgeLocator,
  KnowledgeVersionOrigin,
} from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { guardedOpenChange, useDialogClose } from '../../lib/dialog-guard.js';
import { formatTimestamp } from '../../lib/format.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { DialogShell } from '../dialog-shell.js';
import { DraftGuardDialogs, useDraftGuard } from '../draft-guard.js';
import { RequiredMark } from '../required-mark.js';
import { EmptyState, ErrorState, LoadingState } from '../states.js';
import { Button, buttonVariants } from '../ui/button.js';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible.js';
import { Dialog } from '../ui/dialog.js';
import { DropdownMenuGroup, DropdownMenuItem } from '../ui/dropdown-menu.js';
import { Field, FieldDescription, FieldError, FieldLabel } from '../ui/field.js';
import {
  NumberInput,
  NumberInputControl,
  NumberInputDecrement,
  NumberInputGroup,
  NumberInputIncrement,
} from '../ui/number-input.js';
import { defined } from '../ui/part-class.js';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select.js';
import { Switch } from '../ui/switch.js';
import { Table, TableBody, TableHead, TableHeader, TableRow } from '../ui/table.js';

export type KnowledgeCaps = {
  content: boolean;
  sources: boolean;
  execute: boolean;
  publish: boolean;
  update: boolean;
  import: boolean;
  export: boolean;
};

export const documentStatusLabel = {
  pending: '排队',
  processing: '解析中',
  ready: '可检索',
  failed: '失败',
  disabled: '已停用',
} as const;
export const documentStatusTone = {
  pending: 'default',
  processing: 'default',
  ready: 'success',
  failed: 'danger',
  disabled: 'outline',
} as const;
export const jobStatusLabel = {
  queued: '排队中',
  running: '运行中',
  succeeded: '成功',
  failed: '失败',
  cancelled: '已取消',
} as const;
export const jobStatusTone = {
  queued: 'default',
  running: 'brand',
  succeeded: 'success',
  failed: 'danger',
  cancelled: 'outline',
} as const;
export const jobTypeLabel = {
  ingest: '文档摄取',
  reindex: '重建索引',
  sync: '来源同步',
  source_probe: '来源连接测试',
  wiki_generate: 'Wiki 生成',
  summary: '文档摘要',
  tag_generate: '文档标签',
  cleanup: '清理',
} as const;
export const sourceStatusLabel = {
  active: '启用',
  paused: '已暂停',
  auth_error: '凭证失效',
  disabled: '已停用',
} as const;
export const pageStatusLabel = {
  draft: '草稿',
  published: '已发布',
  stale: '待刷新',
  failed: '生成失败',
} as const;
export const contentKindLabel: Record<KnowledgeContentKind, string> = {
  document: '文档',
  faq: 'FAQ',
  wiki: 'Wiki',
};
const originLabel: Record<KnowledgeVersionOrigin, string> = {
  source: '来源解析',
  manual: '人工编辑',
  faq: 'FAQ',
  wiki: 'Wiki',
};

export const AUDIO_MAX_BYTES = 25_000_000;
const AUDIO_EXTS = new Set(['mp3', 'wav', 'm4a', 'flac', 'ogg']);
const AUDIO_MIMES = new Set(['audio/mpeg', 'audio/wav', 'audio/mp4', 'audio/flac', 'audio/ogg']);

export const isAudioUpload = (f: { name: string; type: string }) => {
  const ext = f.name.split('.').pop()?.toLowerCase();
  const mime = f.type.toLowerCase();
  return (
    (ext !== undefined && AUDIO_EXTS.has(ext)) ||
    mime.startsWith('audio/') ||
    mime === 'application/ogg'
  );
};
export const isAudioMimeType = (m: string) =>
  AUDIO_MIMES.has(m.split(';')[0]?.trim().toLowerCase() ?? '');
export const parseKnowledgeDocumentStatusFilter = (
  next: string,
): 'all' | KnowledgeDocument['status'] | undefined =>
  next === 'all' ? 'all' : knowledgeDocumentStatusSchema.safeParse(next).data;
export const splitCsv = (s: string) =>
  s
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
export const splitLines = (s: string) =>
  s
    .split('\n')
    .map((x) => x.trim())
    .filter(Boolean);
export const versionLabel = (v: KnowledgeDocumentVersion) =>
  `v${v.version} · ${originLabel[v.origin] ?? v.origin}`;
export const scoreKindLabel = (k: 'rrf' | 'rerank' | undefined) =>
  k === 'rerank' ? '重排分数' : 'RRF 分数';
export const toastMut = (msg: string, after?: () => void) => ({
  onSuccess: () => {
    toastSuccess(msg);
    after?.();
  },
  onError: toastError,
});
export const focusOf = (el: HTMLElement | null) => () => (el?.isConnected ? el : null);

export function treeFolders(folders: KnowledgeFolder[]) {
  const byParent = new Map<string | null, KnowledgeFolder[]>();
  for (const f of folders) {
    const list = byParent.get(f.parentId) ?? [];
    list.push(f);
    byParent.set(f.parentId, list);
  }
  const rows: Array<{ id: string; label: string; depth: number }> = [];
  const walk = (pid: string | null, depth: number) => {
    for (const f of byParent.get(pid) ?? []) {
      rows.push({ id: f.id, label: f.name, depth });
      walk(f.id, depth + 1);
    }
  };
  walk(null, 0);
  return rows;
}
export const folderOptions = (folders: KnowledgeFolder[]) => [
  { value: 'null', label: '未分类' },
  ...treeFolders(folders).map((f) => ({ value: f.id, label: `${'　'.repeat(f.depth)}${f.label}` })),
];

export function locatorLabel(loc: KnowledgeLocator | null | undefined): string | null {
  if (!loc) return null;
  const parts: string[] = [];
  if (loc.pageFrom !== undefined)
    parts.push(
      loc.pageTo && loc.pageTo !== loc.pageFrom
        ? `第 ${loc.pageFrom}–${loc.pageTo} 页`
        : `第 ${loc.pageFrom} 页`,
    );
  if (loc.timeFromMs !== undefined && loc.timeToMs !== undefined) {
    const hrs = loc.timeFromMs >= 3_600_000 || loc.timeToMs >= 3_600_000;
    parts.push(`${formatTimestamp(loc.timeFromMs, hrs)}–${formatTimestamp(loc.timeToMs, hrs)}`);
  }
  if (loc.lineFrom !== undefined)
    parts.push(
      loc.lineTo && loc.lineTo !== loc.lineFrom
        ? `第 ${loc.lineFrom}–${loc.lineTo} 行`
        : `第 ${loc.lineFrom} 行`,
    );
  if (loc.headingPath?.length) parts.push(loc.headingPath.join(' › '));
  if (loc.sheet) parts.push(`工作表 ${loc.sheet}`);
  if (loc.cellRange) parts.push(`单元格 ${loc.cellRange}`);
  return parts.length ? parts.join(' · ') : null;
}

export function keyedEntries(lines: readonly string[], prefix: string) {
  const counts = new Map<string, number>();
  return lines.map((line) => {
    const n = (counts.get(line) ?? 0) + 1;
    counts.set(line, n);
    return { key: `${prefix}-${line}-${n}`, line };
  });
}

export function useSelection<T extends { id: string }>(items: readonly T[]) {
  const [ids, setIds] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    const vis = new Set(items.map((x) => x.id));
    setIds((cur) => {
      const next = new Set([...cur].filter((id) => vis.has(id)));
      return next.size === cur.size ? cur : next;
    });
  }, [items]);
  const selected = items.filter((x) => ids.has(x.id));
  const all = items.length > 0 && items.every((x) => ids.has(x.id));
  const toggle = (id: string) =>
    setIds((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const setAll = (checked: boolean) =>
    setIds(checked ? new Set(items.map((x) => x.id)) : new Set());
  const clear = () => setIds(new Set());
  return { ids, selected, all, toggle, setAll, clear };
}

export function ModalDialog({
  title,
  description,
  className,
  finalFocus,
  pending = false,
  dirty = false,
  draft,
  footer,
  onClose,
  children,
}: {
  title: string;
  description?: string | undefined;
  className?: string | undefined;
  finalFocus?: ComponentProps<typeof DialogShell>['finalFocus'];
  pending?: boolean | undefined;
  dirty?: boolean | undefined;
  draft?: string | undefined;
  footer?: ReactNode | ((close: () => void) => ReactNode);
  onClose: () => void;
  children:
    | ReactNode
    | ((api: { close: () => void; finish: (after?: () => void) => void }) => ReactNode);
}) {
  const dialog = useDialogClose(onClose);
  const guard = useDraftGuard(dirty, pending, dialog.close);
  const api = {
    close: draft !== undefined ? guard.close : dialog.close,
    finish: (after?: () => void) => {
      if (draft !== undefined) guard.finish();
      if (after) dialog.finish(after);
      else if (draft === undefined) dialog.close();
    },
  };
  return (
    <Dialog
      open={dialog.open}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
      onOpenChange={guardedOpenChange(pending, api.close)}
    >
      <DialogShell
        title={title}
        closeDisabled={pending}
        footer={typeof footer === 'function' ? footer(api.close) : footer}
        {...defined({ description, className, finalFocus })}
      >
        {typeof children === 'function' ? children(api) : children}
        {draft !== undefined && <DraftGuardDialogs guard={guard} draft={draft} pending={pending} />}
      </DialogShell>
    </Dialog>
  );
}

export function QueryView({
  pending,
  error,
  errorTitle,
  onRetry,
  rows = 3,
  layout,
  empty,
  emptyProps,
  children,
}: {
  pending: boolean;
  error?: unknown;
  errorTitle?: string | undefined;
  onRetry?: (() => void) | undefined;
  rows?: number | undefined;
  layout?: 'rows' | 'cards' | undefined;
  empty?: boolean | undefined;
  emptyProps?: ComponentProps<typeof EmptyState> | undefined;
  children?: ReactNode;
}) {
  if (pending) return <LoadingState rows={rows} {...defined({ layout })} />;
  if (error) return <ErrorState error={error} {...defined({ title: errorTitle, onRetry })} />;
  if (empty && emptyProps) return <EmptyState {...emptyProps} />;
  return <>{children}</>;
}

export type MenuSpec = {
  label: string;
  icon?: LucideIcon | undefined;
  onSelect: () => void;
  disabled?: boolean | undefined;
  busy?: boolean | undefined;
  variant?: 'default' | 'destructive' | undefined;
  show?: boolean | undefined;
};

export const MenuItems = ({ items }: { items: readonly MenuSpec[] }) => (
  <DropdownMenuGroup>
    {items
      .filter((x) => x.show !== false)
      .map((x) => {
        const Icon = x.icon;
        return (
          <DropdownMenuItem
            key={x.label}
            onSelect={x.onSelect}
            {...defined({ disabled: x.disabled, 'aria-busy': x.busy, variant: x.variant })}
          >
            {Icon && <Icon aria-hidden="true" />} {x.label}
          </DropdownMenuItem>
        );
      })}
  </DropdownMenuGroup>
);

export const LField = ({
  id,
  label,
  req,
  err,
  desc,
  className,
  children,
}: {
  id?: string | undefined;
  label: string;
  req?: boolean | undefined;
  err?: string | null | undefined;
  desc?: ReactNode | undefined;
  className?: string | undefined;
  children: ReactNode;
}) => (
  <Field className={cn('gap-1.5', className)} data-invalid={Boolean(err) || undefined}>
    <FieldLabel {...defined({ htmlFor: id })}>
      {label}
      {req && <RequiredMark />}
    </FieldLabel>
    {children}
    {desc && <FieldDescription>{desc}</FieldDescription>}
    {err && <FieldError>{err}</FieldError>}
  </Field>
);

export const InlineSwitch = ({
  label,
  ariaLabel,
  checked,
  onChange,
  disabled,
}: {
  label: string;
  ariaLabel?: string | undefined;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean | undefined;
}) => (
  <span className="flex items-center gap-2 text-sm text-muted-foreground">
    <Switch
      checked={checked}
      onCheckedChange={onChange}
      aria-label={ariaLabel ?? label}
      {...defined({ disabled })}
    />
    {label}
  </span>
);

export const Disclosure = ({
  label,
  open,
  onOpenChange,
  className,
  triggerClassName,
  children,
}: {
  label: ReactNode;
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  className?: string | undefined;
  triggerClassName?: string | undefined;
  children: ReactNode;
}) => (
  <Collapsible className={className} {...defined({ open, onOpenChange })}>
    <CollapsibleTrigger
      type="button"
      className={cn(
        'group flex w-full cursor-pointer items-center gap-1 text-left text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring',
        triggerClassName,
      )}
    >
      <ChevronRight
        className="size-3.5 shrink-0 transition-transform group-aria-expanded:rotate-90"
        aria-hidden="true"
      />
      {label}
    </CollapsibleTrigger>
    <CollapsibleContent keepMounted hiddenUntilFound>
      {children}
    </CollapsibleContent>
  </Collapsible>
);

export const BatchBar = ({
  label,
  count,
  actions,
  onClear,
}: {
  label: string;
  count: number;
  actions: readonly {
    label: string;
    icon?: LucideIcon | undefined;
    variant?: 'outline' | 'destructive' | undefined;
    disabled?: boolean | undefined;
    busy?: boolean | undefined;
    title?: string | undefined;
    show?: boolean | undefined;
    onClick: () => void;
  }[];
  onClear: () => void;
}) => (
  <Toolbar
    aria-label={label}
    className="flex min-w-0 flex-wrap items-center gap-2 rounded-item bg-sunken px-3 py-2"
  >
    <span className="text-xs text-fg">已选 {count} 个</span>
    {actions
      .filter((a) => a.show !== false)
      .map((a) => {
        const Icon = a.icon;
        return (
          <ToolbarButton
            key={a.label}
            className={buttonVariants({ variant: a.variant ?? 'outline', size: 'sm' })}
            onClick={a.onClick}
            {...defined({ disabled: a.disabled, 'aria-busy': a.busy, title: a.title })}
          >
            {Icon && <Icon data-icon="inline-start" aria-hidden="true" />}
            {a.label}
          </ToolbarButton>
        );
      })}
    <ToolbarButton
      className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }), 'ml-auto')}
      onClick={onClear}
    >
      取消选择
    </ToolbarButton>
  </Toolbar>
);

export const TreeItemButton = ({
  active,
  depth = 0,
  onClick,
  dataPageId,
  className,
  children,
}: {
  active: boolean;
  depth?: number | undefined;
  onClick: () => void;
  dataPageId?: string | undefined;
  className?: string | undefined;
  children: ReactNode;
}) => (
  <ButtonPrimitive
    aria-current={active ? 'true' : undefined}
    onClick={onClick}
    style={{ '--tree-indent': `${8 + depth * 12}px` } as CSSProperties}
    {...(dataPageId ? { 'data-page-id': dataPageId } : {})}
    className={cn(
      'flex min-w-0 rounded-item py-1.5 pr-2 pl-(--tree-indent) text-left text-sm transition-colors duration-150 ease-out-soft',
      active
        ? 'bg-selected font-medium text-selected-foreground'
        : 'text-muted-foreground hover:bg-hover hover:text-fg',
      className,
    )}
  >
    {children}
  </ButtonPrimitive>
);

export const SimpleTable = ({
  label,
  className,
  size,
  headers,
  children,
}: {
  label: string;
  className?: string | undefined;
  size?: ComponentProps<typeof Table>['size'];
  headers: readonly {
    key?: string | undefined;
    label: ReactNode;
    className?: string | undefined;
    scope?: 'col' | undefined;
  }[];
  children: ReactNode;
}) => (
  <Table aria-label={label} {...defined({ className, size })}>
    <TableHeader>
      <TableRow>
        {headers.map((h, i) => (
          <TableHead
            key={h.key ?? (typeof h.label === 'string' && h.label ? h.label : `col-${i}`)}
            {...defined({ className: h.className, scope: h.scope })}
          >
            {h.label}
          </TableHead>
        ))}
      </TableRow>
    </TableHeader>
    <TableBody>{children}</TableBody>
  </Table>
);

export function LineDiffColumns({
  addedLines,
  removedLines,
  addedLabel = '新增行',
  removedLabel = '删除行',
}: {
  addedLines: readonly string[];
  removedLines: readonly string[];
  addedLabel?: string;
  removedLabel?: string;
}) {
  return (
    <div className="grid min-w-0 gap-3 sm:grid-cols-2">
      {[
        {
          entries: keyedEntries(addedLines, 'add'),
          label: addedLabel,
          prefix: '+',
          tone: 'text-success',
          key: 'add',
        },
        {
          entries: keyedEntries(removedLines, 'rem'),
          label: removedLabel,
          prefix: '−',
          tone: 'text-danger',
          key: 'rem',
        },
      ].map((c) => (
        <div key={c.key} className="flex min-w-0 flex-col gap-1">
          <span className={cn('text-xs font-medium', c.tone)}>{c.label}</span>
          {c.entries.length === 0 ? (
            <span className="text-xs text-muted-foreground">无</span>
          ) : (
            <ul className="flex flex-col gap-0.5 font-mono text-2xs">
              {c.entries.map((e) => (
                <li key={e.key} className={cn('whitespace-pre-wrap break-words', c.tone)}>
                  {c.prefix} {e.line}
                </li>
              ))}
            </ul>
          )}
        </div>
      ))}
    </div>
  );
}

export const SimpleSelect = ({
  id,
  value,
  options,
  onValueChange,
  disabled,
  ariaLabel,
  className = 'w-full',
}: {
  id?: string | undefined;
  value: string;
  options: readonly { value: string; label: string; disabled?: boolean | undefined }[];
  onValueChange: (v: string) => void;
  disabled?: boolean | undefined;
  ariaLabel?: string | undefined;
  className?: string | undefined;
}) => (
  <Select
    value={value}
    onValueChange={(next) => next !== null && onValueChange(next)}
    items={options.map(({ value: v, label }) => ({ value: v, label }))}
    {...defined({ disabled })}
  >
    <SelectTrigger className={className} {...defined({ id, 'aria-label': ariaLabel })}>
      <SelectValue />
    </SelectTrigger>
    <SelectContent>
      <SelectGroup>
        {options.map((o) => (
          <SelectItem key={o.value} value={o.value} {...defined({ disabled: o.disabled })}>
            {o.label}
          </SelectItem>
        ))}
      </SelectGroup>
    </SelectContent>
  </Select>
);

export const NumericStepField = ({
  id,
  label,
  value,
  onChange,
  min,
  max,
  step = 1,
  disabled,
  invalid,
  error,
  inputRef,
  onBlur,
  className,
  inputClassName,
  inputMode,
}: {
  id: string;
  label: string;
  value: number | null;
  onChange: (next: number | null) => void;
  min?: number | undefined;
  max?: number | undefined;
  step?: number | undefined;
  disabled?: boolean | undefined;
  invalid?: boolean | undefined;
  error?: ReactNode | undefined;
  inputRef?: ((el: HTMLInputElement | null) => void) | undefined;
  onBlur?: (() => void) | undefined;
  className?: string | undefined;
  inputClassName?: string | undefined;
  inputMode?: 'numeric' | 'decimal' | undefined;
}) => (
  <Field className={cn('gap-1', className)} data-invalid={invalid || undefined}>
    <FieldLabel htmlFor={id}>{label}</FieldLabel>
    <NumberInput
      value={value}
      step={step}
      className={inputClassName}
      onValueChange={(next, d) => (d.reason === 'input-commit' ? d.cancel() : onChange(next))}
      {...defined({ min, max, disabled })}
    >
      <NumberInputGroup>
        <NumberInputDecrement />
        <NumberInputControl id={id} {...defined({ ref: inputRef, inputMode, onBlur })} />
        <NumberInputIncrement />
      </NumberInputGroup>
    </NumberInput>
    {error && <FieldError id={`${id}-error`}>{error}</FieldError>}
  </Field>
);

export const ErrorText = ({ children, size = 'sm' }: { children: string; size?: 'xs' | 'sm' }) => (
  <p role="alert" className={cn('text-danger', size === 'xs' ? 'text-xs' : 'text-sm')}>
    {children}
  </p>
);

export const DialogActions = ({
  onCancel,
  submitLabel,
  pending,
  disabled,
  form,
  cancelLabel = '取消',
  extra,
}: {
  onCancel: () => void;
  submitLabel?: string | undefined;
  pending?: boolean | undefined;
  disabled?: boolean | undefined;
  form?: string | undefined;
  cancelLabel?: string | undefined;
  extra?: ReactNode | undefined;
}) => (
  <div className="flex justify-end gap-2">
    {extra}
    <Button type="button" variant="outline" onClick={onCancel} disabled={Boolean(pending)}>
      {cancelLabel}
    </Button>
    {submitLabel && (
      <Button
        type="submit"
        {...defined({ form })}
        disabled={Boolean(pending || disabled)}
        aria-busy={Boolean(pending)}
      >
        {submitLabel}
      </Button>
    )}
  </div>
);
