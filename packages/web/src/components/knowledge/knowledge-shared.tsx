import {
  type KnowledgeBase,
  type KnowledgeDocument,
  knowledgeDocumentStatusSchema,
} from '@agentport/shared';
import type { MenuController } from '@ui-sdk/react/menu';
import { Toolbar, ToolbarButton } from '@ui-sdk/react/toolbar';
import {
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
  useEffect,
  useRef,
  useState,
} from 'react';
import { type Control, type FieldPath, type FieldValues, useController } from 'react-hook-form';
import {
  errorMessage,
  type KnowledgeContentKind,
  type KnowledgeDocumentVersion,
  type KnowledgeFolder,
  type KnowledgeLocator,
  type KnowledgeVersionOrigin,
  type KnowledgeWikiPageDetail,
} from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { formatTimestamp } from '../../lib/format.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { FormDialog, type FormDialogProps, FormField } from '../form-fields.js';
import { ActionConfirm, type StatusMapEntry, useActionConfirm } from '../list-scaffold.js';
import { PageNote } from '../page.js';
import { Button, buttonVariants } from '../ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
} from '../ui/dropdown-menu.js';
import { FieldError } from '../ui/field.js';
import { PasswordInput, PasswordInputControl, PasswordInputToggle } from '../ui/password-input.js';

export type KnowledgeCaps = {
  content: boolean;
  sources: boolean;
  execute: boolean;
  publish: boolean;
  update: boolean;
  import: boolean;
  export: boolean;
};

const labelsOf = <T extends Record<string, StatusMapEntry>>(map: T) =>
  Object.fromEntries(Object.entries(map).map(([k, v]) => [k, v.label])) as {
    [K in keyof T]: string;
  };

export const baseStatusMap: Record<KnowledgeBase['status'], StatusMapEntry> = {
  active: { label: '启用', tone: 'success' },
  disabled: { label: '停用', tone: 'outline' },
};
export const documentStatusMap = {
  pending: { label: '排队', tone: 'default' },
  processing: { label: '解析中', tone: 'default' },
  ready: { label: '可检索', tone: 'success' },
  failed: { label: '失败', tone: 'danger' },
  disabled: { label: '已停用', tone: 'outline' },
} as const satisfies Record<KnowledgeDocument['status'], StatusMapEntry>;
export const documentStatusLabel = labelsOf(documentStatusMap);

export const jobStatusMap = {
  queued: { label: '排队中', tone: 'default' },
  running: { label: '运行中', tone: 'brand' },
  succeeded: { label: '成功', tone: 'success' },
  failed: { label: '失败', tone: 'danger' },
  cancelled: { label: '已取消', tone: 'outline' },
} as const satisfies Record<string, StatusMapEntry>;
export const jobStatusLabel = labelsOf(jobStatusMap);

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

export const sourceStatusMap = {
  active: { label: '启用', tone: 'success' },
  paused: { label: '已暂停', tone: 'outline' },
  auth_error: { label: '凭证失效', tone: 'danger' },
  disabled: { label: '已停用', tone: 'outline' },
} as const satisfies Record<string, StatusMapEntry>;
export const sourceStatusLabel = labelsOf(sourceStatusMap);

export const pageStatusMap = {
  draft: { label: '草稿', tone: 'outline' },
  published: { label: '已发布', tone: 'success' },
  stale: { label: '待刷新', tone: 'warn' },
  failed: { label: '生成失败', tone: 'danger' },
} as const satisfies Record<string, StatusMapEntry>;
export const pageStatusLabel = labelsOf(pageStatusMap);

export const contentKindLabel: Record<KnowledgeContentKind, string> = {
  document: '文档',
  faq: 'FAQ',
  wiki: 'Wiki',
};
export const parseKnowledgeDocumentStatusFilter = (
  next: string,
): 'all' | KnowledgeDocument['status'] | undefined => {
  if (next === 'all') return 'all';
  const p = knowledgeDocumentStatusSchema.safeParse(next);
  return p.success ? p.data : undefined;
};

const originLabel: Record<KnowledgeVersionOrigin, string> = {
  source: '来源解析',
  manual: '人工编辑',
  faq: 'FAQ',
  wiki: 'Wiki',
};
export const AUDIO_MAX_BYTES = 25_000_000;
const AUDIO_EXT = new Set(['mp3', 'wav', 'm4a', 'flac', 'ogg']);
const AUDIO_MIME = new Set(['audio/mpeg', 'audio/wav', 'audio/mp4', 'audio/flac', 'audio/ogg']);
export const isAudioUpload = (f: { name: string; type: string }) => {
  const ext = f.name.split('.').pop()?.toLowerCase();
  const t = f.type.toLowerCase();
  return (
    (ext !== undefined && AUDIO_EXT.has(ext)) || t.startsWith('audio/') || t === 'application/ogg'
  );
};
export const isAudioMimeType = (m: string) =>
  AUDIO_MIME.has(m.split(';')[0]?.trim().toLowerCase() ?? '');

function walkTree<T extends { id: string }>(
  items: T[],
  parentOf: (item: T) => string | null,
  sort?: (a: T, b: T) => number,
) {
  const byParent = new Map<string | null, T[]>();
  for (const it of items) {
    const pid = parentOf(it);
    byParent.set(pid, [...(byParent.get(pid) ?? []), it]);
  }
  if (sort) for (const list of byParent.values()) list.sort(sort);
  const rows: Array<{ item: T; depth: number }> = [];
  const seen = new Set<string>();
  const walk = (pid: string | null, depth: number) => {
    for (const it of byParent.get(pid) ?? []) {
      if (seen.has(it.id)) continue;
      seen.add(it.id);
      rows.push({ item: it, depth });
      walk(it.id, depth + 1);
    }
  };
  walk(null, 0);
  for (const it of items) if (!seen.has(it.id)) rows.push({ item: it, depth: 0 });
  return rows;
}

export const treeFolders = (folders: KnowledgeFolder[]) =>
  walkTree(folders, (f) => f.parentId).map(({ item, depth }) => ({
    id: item.id,
    label: item.name,
    depth,
  }));
export const folderOptions = (folders: KnowledgeFolder[]) => [
  { value: 'null', label: '未分类' },
  ...treeFolders(folders).map((f) => ({ value: f.id, label: `${'　'.repeat(f.depth)}${f.label}` })),
];

export type WikiPageSummary = Omit<KnowledgeWikiPageDetail, 'versions' | 'nextCursor'>;
export const wikiTreePages = (pages: WikiPageSummary[]) =>
  walkTree(
    pages,
    (p) => p.parentId ?? null,
    (a, b) => (a.position ?? 0) - (b.position ?? 0) || a.title.localeCompare(b.title),
  ).map(({ item, depth }) => ({ page: item, depth }));

export const versionLabel = (v: KnowledgeDocumentVersion) =>
  `v${v.version} · ${originLabel[v.origin] ?? v.origin}`;
const rangePart = (from: number | undefined, to: number | undefined, unit: string) =>
  from === undefined
    ? null
    : `第 ${from}${to !== undefined && to !== from ? `–${to}` : ''} ${unit}`;

export function locatorLabel(loc: KnowledgeLocator | null | undefined): string | null {
  if (!loc) return null;
  const h = (loc.timeFromMs ?? 0) >= 3_600_000 || (loc.timeToMs ?? 0) >= 3_600_000;
  const parts = [
    rangePart(loc.pageFrom, loc.pageTo, '页'),
    loc.timeFromMs !== undefined && loc.timeToMs !== undefined
      ? `${formatTimestamp(loc.timeFromMs, h)}–${formatTimestamp(loc.timeToMs, h)}`
      : null,
    rangePart(loc.lineFrom, loc.lineTo, '行'),
    loc.headingPath?.length ? loc.headingPath.join(' › ') : null,
    loc.sheet ? `工作表 ${loc.sheet}` : null,
    loc.cellRange ? `单元格 ${loc.cellRange}` : null,
  ].filter((p): p is string => Boolean(p));
  return parts.length > 0 ? parts.join(' · ') : null;
}

export const scoreKindLabel = (k: 'rrf' | 'rerank' | undefined) =>
  k === 'rerank' ? '重排分数' : 'RRF 分数';
export const splitCsv = (v: string) =>
  v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
export const splitLines = (v: string) =>
  v
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
export const readString = (meta: Record<string, unknown> | undefined, key: string) =>
  typeof meta?.[key] === 'string' && meta[key] !== '' ? (meta[key] as string) : null;
export const connectedEl = (el: HTMLElement | null) => (el?.isConnected ? el : null);
export const focusProps = (ref: { current: HTMLElement | null }) => {
  const set = (e: SyntheticEvent<HTMLElement>) => {
    ref.current = e.currentTarget;
  };
  return { onFocus: set, onPointerDown: set, onClick: set };
};

export const onToast = (msg: string, after?: () => void) => ({
  onSuccess: () => {
    toastSuccess(msg);
    after?.();
  },
  onError: toastError,
});

export const queryStateProps = (q: {
  isPending: boolean;
  isError: boolean;
  data: unknown;
  error: unknown;
  isFetchNextPageError?: boolean;
  refetch: () => Promise<unknown>;
}) => ({
  isLoading: q.isPending,
  error: q.isError && !q.data ? q.error : undefined,
  refreshError: q.isError && q.data && !q.isFetchNextPageError ? q.error : undefined,
  onRetry: () => void q.refetch(),
});

export function useDialogControl(onClose: () => void) {
  const finishRef = useRef<() => void>(onClose);
  const done = (msg: string, after?: () => void) =>
    onToast(msg, () => {
      finishRef.current();
      after?.();
    });
  return { finishRef, done };
}

export function KbFormDialog({
  draft,
  finishRef,
  children,
  ...rest
}: Omit<FormDialogProps, 'confirmDiscard' | 'children'> & {
  draft: string;
  finishRef: RefObject<() => void>;
  children: ReactNode;
}) {
  return (
    <FormDialog {...rest} confirmDiscard={{ draft }}>
      {(controls) => {
        finishRef.current = controls.finish;
        return children;
      }}
    </FormDialog>
  );
}

export function useSelection<T extends { id: string }>(items: T[]) {
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    const visible = new Set(items.map((i) => i.id));
    setSelectedIds((prev) => {
      const next = new Set([...prev].filter((id) => visible.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [items]);
  const toggleOne = (id: string) =>
    setSelectedIds((prev) => {
      const n = new Set(prev);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  return {
    selectedIds,
    selectedItems: items.filter((i) => selectedIds.has(i.id)),
    allSelected: items.length > 0 && items.every((i) => selectedIds.has(i.id)),
    toggleOne,
    toggleAll: (c: boolean) => setSelectedIds(c ? new Set(items.map((i) => i.id)) : new Set()),
    clearSelection: () => setSelectedIds(new Set()),
  };
}

export function SelectionToolbar({
  ariaLabel,
  count,
  onClear,
  children,
}: {
  ariaLabel: string;
  count: number;
  onClear: () => void;
  children: ReactNode;
}) {
  return (
    <Toolbar
      aria-label={ariaLabel}
      className="flex min-w-0 flex-wrap items-center gap-2 rounded-item bg-sunken px-3 py-2"
    >
      <span className="text-xs text-fg">已选 {count} 个</span>
      {children}
      <ToolbarButton
        className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }), 'ml-auto')}
        onClick={onClear}
      >
        取消选择
      </ToolbarButton>
    </Toolbar>
  );
}

export type ControlledMenuItem = {
  key: string;
  show?: boolean;
  icon?: ReactNode;
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  variant?: 'destructive';
};

export function ControlledMenu<T>({
  controller,
  width = 'w-40',
  items,
}: {
  controller: MenuController<T>;
  width?: string;
  items: (payload: T) => ControlledMenuItem[];
}) {
  return (
    <DropdownMenu controller={controller}>
      <DropdownMenuContent align="end" sideOffset={4} className={width}>
        {(state) => {
          const payload = state.payload as T | undefined;
          if (!payload) return null;
          return (
            <DropdownMenuGroup>
              {items(payload)
                .filter((i) => i.show !== false)
                .map((i) => (
                  <DropdownMenuItem
                    key={i.key}
                    {...(i.variant ? { variant: i.variant } : {})}
                    {...(i.disabled !== undefined ? { disabled: i.disabled } : {})}
                    onSelect={i.onSelect}
                  >
                    {i.icon} {i.label}
                  </DropdownMenuItem>
                ))}
            </DropdownMenuGroup>
          );
        }}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function InlineRetryBanner({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <div
      role="alert"
      className="flex items-center gap-2 rounded-item border border-line px-3 py-2 text-xs text-danger"
    >
      <span className="min-w-0 flex-1">{errorMessage(error)}</span>
      {onRetry ? (
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          重试
        </Button>
      ) : null}
    </div>
  );
}

export function QueryRetryRow({
  message,
  onRetry,
  className,
}: {
  message: string;
  onRetry: () => void;
  className?: string;
}) {
  return (
    <div className={cn('flex items-center gap-2', className)}>
      <FieldError>{message}</FieldError>
      <Button type="button" variant="link" size="xs" onClick={onRetry}>
        重试
      </Button>
    </div>
  );
}

export function StalePollingNote({
  description,
  onRefresh,
}: {
  description: string;
  onRefresh: () => void;
}) {
  return (
    <PageNote
      title="已停止自动刷新"
      description={description}
      action={
        <Button variant="outline" size="sm" onClick={onRefresh}>
          刷新
        </Button>
      }
    />
  );
}

export function RhfSecret<T extends FieldValues>({
  control,
  name,
  id,
  label,
  required = false,
  disabled = false,
  description,
  placeholder,
  className,
}: {
  control: Control<T>;
  name: FieldPath<T>;
  id: string;
  label: ReactNode;
  required?: boolean | undefined;
  disabled?: boolean | undefined;
  description?: ReactNode | undefined;
  placeholder?: string | undefined;
  className?: string | undefined;
}) {
  const { field, fieldState } = useController({ control, name });
  const error = fieldState.error?.message;
  return (
    <FormField
      label={label}
      htmlFor={id}
      required={required}
      error={error}
      {...(description !== undefined ? { description } : {})}
      className={cn('gap-1.5', className)}
    >
      <PasswordInput
        name={field.name}
        autoComplete="off"
        disabled={Boolean(disabled)}
        value={typeof field.value === 'string' ? field.value : ''}
        onValueChange={field.onChange}
      >
        <PasswordInputControl
          id={id}
          ref={field.ref}
          onBlur={field.onBlur}
          aria-required={required ? 'true' : undefined}
          aria-invalid={Boolean(error)}
          {...(placeholder !== undefined ? { placeholder } : {})}
        />
        <PasswordInputToggle />
      </PasswordInput>
    </FormField>
  );
}

export function ReloadableFormDialog({
  title,
  formId,
  draft,
  isDirty,
  isSubmitting,
  submitDisabled,
  submitLabel,
  hasError,
  confirmBeforeReload,
  reloadTitle,
  reloadDescription,
  reloadConfirmLabel,
  finishRef,
  onReload,
  onSubmit,
  onClose,
  onError,
  children,
}: {
  title: string;
  formId: string;
  draft: string;
  isDirty: boolean;
  isSubmitting: boolean;
  submitDisabled: boolean;
  submitLabel: string;
  hasError: boolean;
  confirmBeforeReload: boolean;
  reloadTitle: string;
  reloadDescription: string;
  reloadConfirmLabel: string;
  finishRef: RefObject<() => void>;
  onReload: () => Promise<void>;
  onSubmit: () => void;
  onClose: () => void;
  onError?: (msg: string) => void;
  children: ReactNode;
}) {
  const reloadConfirm = useActionConfirm<true>(async () => {
    await onReload();
    finishRef.current();
  });
  const pending = isSubmitting || reloadConfirm.pending;
  const runDirect = async () => {
    try {
      await onReload();
      finishRef.current();
    } catch (r) {
      onError?.(errorMessage(r));
    }
  };

  return (
    <>
      <KbFormDialog
        onClose={onClose}
        title={title}
        size="md"
        formId={formId}
        isDirty={isDirty}
        isSubmitting={pending}
        draft={draft}
        finishRef={finishRef}
        onSubmit={onSubmit}
        footer={(controls) => (
          <div className="flex justify-end gap-2">
            {hasError ? (
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                onClick={() => (confirmBeforeReload ? reloadConfirm.ask(true) : void runDirect())}
              >
                重新加载
              </Button>
            ) : null}
            <Button type="button" variant="outline" onClick={controls.close} disabled={pending}>
              取消
            </Button>
            <Button
              type="submit"
              form={formId}
              disabled={pending || submitDisabled}
              aria-busy={pending}
            >
              {pending ? '保存中…' : submitLabel}
            </Button>
          </div>
        )}
      >
        {children}
      </KbFormDialog>
      <ActionConfirm
        state={reloadConfirm}
        title={reloadTitle}
        description={reloadDescription}
        confirmLabel={reloadConfirmLabel}
        tone="danger"
      />
    </>
  );
}
