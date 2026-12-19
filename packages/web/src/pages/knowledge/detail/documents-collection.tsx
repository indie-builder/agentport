import type { KnowledgeDocument } from '@agentport/shared';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import * as L from 'lucide-react';
import { type DragEvent, useRef, useState } from 'react';

import * as CC from '../../../components/crud-collection.js';
import { FilterSelect } from '../../../components/filter-select.js';
import * as Kc from '../../../components/knowledge/knowledge-common.js';
import { SearchInput } from '../../../components/search-input.js';
import { StatusBadge } from '../../../components/status-badge.js';
import { Button, buttonVariants } from '../../../components/ui/button.js';
import { Card, CardContent } from '../../../components/ui/card.js';
import { Checkbox } from '../../../components/ui/checkbox.js';
import * as DM from '../../../components/ui/dropdown-menu.js';
import { Field, FieldLabel } from '../../../components/ui/field.js';
import { type createFileInputController, FileInput } from '../../../components/ui/file-input.js';
import { Input } from '../../../components/ui/input.js';
import { Popover, PopoverContent, PopoverTrigger } from '../../../components/ui/popover.js';
import * as T from '../../../components/ui/table.js';
import { type ListView, ViewToggle } from '../../../components/view-toggle.js';
import { api } from '../../../lib/api.js';
import { cn } from '../../../lib/cn.js';
import { formatBytes, formatDateTime, formatRelative } from '../../../lib/format.js';
import { isImeComposing } from '../../../lib/ime.js';
import { useUpdateKnowledgeDocument } from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';

type DocSort = 'updated' | 'created' | 'title';

const SORT_OPTS = [
  { value: 'updated', label: '最近更新' },
  { value: 'created', label: '最近创建' },
  { value: 'title', label: '名称' },
] as const;
const STATUS_OPTS = CC.toOpts(Kc.documentStatusLabel, '全部状态');

export function DocumentsToolbar(p: {
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
  queryDraft: string;
  onQueryDraftChange: (next: string) => void;
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
  status: 'all' | KnowledgeDocument['status'];
  tag: string;
  tagNames: readonly string[];
  sort: DocSort | undefined;
  metadataFilter: { key: string; value: string } | null;
  onStatusChange: (next: KnowledgeDocument['status'] | undefined) => void;
  onTagChange: (next: string | undefined) => void;
  onSortChange: (next: DocSort | undefined) => void;
  onMetadataFilterChange: (next: { key: string; value: string } | null) => void;
  filtersActive: boolean;
  onClearAllFilters: () => void;
  viewMode: ListView;
  onViewModeChange: (next: ListView) => void;
  statusText: string;
  canManage: boolean;
  uploading: { done: number; total: number; failed: number } | null;
  uploadCtrl: ReturnType<typeof createFileInputController>;
  folderCtrl: ReturnType<typeof createFileInputController>;
  onFiles: (files: File[]) => void;
  onOpenUrl: () => void;
  onOpenManual: () => void;
  onOpenTags: () => void;
}) {
  const [filterOpen, setFilterOpen] = useState(false);
  const [metaKeyDraft, setMetaKeyDraft] = useState('');
  const [metaValDraft, setMetaValDraft] = useState('');

  const tagOpts = [{ value: 'all', label: '全部标签' }, ...p.tagNames.map((t) => ({ value: t, label: t }))];
  const popoverFilterCount =
    (p.status !== 'all' ? 1 : 0) + (p.tag !== 'all' ? 1 : 0) + (p.metadataFilter !== null ? 1 : 0);

  const applyMetadataFilter = () => {
    const key = metaKeyDraft.trim();
    const value = metaValDraft.trim();
    p.onMetadataFilterChange(key ? { key, value } : null);
    setFilterOpen(false);
  };

  return (
    <div className="flex min-w-0 flex-nowrap items-center gap-2">
      <Button
        type="button"
        variant="outline"
        size="icon"
        aria-label={p.sidebarCollapsed ? '展开文件夹栏' : '收起文件夹栏'}
        title={p.sidebarCollapsed ? '展开文件夹栏' : '收起文件夹栏'}
        onClick={p.onToggleSidebar}
        className="shrink-0"
      >
        {p.sidebarCollapsed ? <L.PanelLeftOpen aria-hidden="true" /> : <L.PanelLeftClose aria-hidden="true" />}
      </Button>
      <div
        className="min-w-36 max-w-56 flex-1"
        onCompositionStart={p.onCompositionStart}
        onCompositionEnd={p.onCompositionEnd}
      >
        <SearchInput
          label="搜索文档"
          placeholder="搜索文档…"
          value={p.queryDraft}
          onChange={p.onQueryDraftChange}
          className="w-full"
        />
      </div>

      <Popover
        open={filterOpen}
        onOpenChange={(next) => {
          if (next) {
            setMetaKeyDraft(p.metadataFilter?.key ?? '');
            setMetaValDraft(p.metadataFilter?.value ?? '');
          }
          setFilterOpen(next);
        }}
      >
        <PopoverTrigger
          render={
            <Button variant="outline" className="shrink-0" aria-label="筛选文档">
              <L.ListFilter data-icon="inline-start" aria-hidden="true" />
              筛选
              {popoverFilterCount > 0 && (
                <span className="rounded-full bg-selected px-1.5 font-mono text-2xs tabular-nums text-fg">
                  {popoverFilterCount}
                </span>
              )}
              <L.ChevronDown data-icon="inline-end" aria-hidden="true" />
            </Button>
          }
        />
        <PopoverContent align="start" className="w-72">
          <div className="flex flex-col gap-3">
            <Field className="gap-1">
              <FieldLabel>状态</FieldLabel>
              <FilterSelect
                label="按状态筛选"
                value={p.status}
                options={STATUS_OPTS}
                className="w-full"
                onValueChange={(n) => {
                  const v = Kc.parseKnowledgeDocumentStatusFilter(n);
                  if (v) p.onStatusChange(v === 'all' ? undefined : v);
                }}
              />
            </Field>
            <Field className="gap-1">
              <FieldLabel>标签</FieldLabel>
              <FilterSelect
                label="按标签筛选"
                value={p.tag}
                options={tagOpts}
                className="w-full"
                onValueChange={(n) => p.onTagChange(n === 'all' ? undefined : n)}
              />
            </Field>
            <Field className="gap-1">
              <FieldLabel>排序</FieldLabel>
              <FilterSelect
                label="按排序展示文档"
                value={p.sort ?? 'created'}
                options={SORT_OPTS}
                className="w-full"
                onValueChange={(n) => p.onSortChange(n === 'updated' || n === 'title' ? n : undefined)}
              />
            </Field>
            <div className="flex flex-col gap-2 border-t border-line pt-2.5">
              <span className="text-xs font-medium text-fg">自定义元数据</span>
              <div className="grid grid-cols-2 gap-1.5">
                <Input
                  value={metaKeyDraft}
                  maxLength={64}
                  placeholder="键名"
                  aria-label="元数据键名"
                  className="h-7 font-mono text-xs"
                  onChange={(e) => setMetaKeyDraft(e.target.value)}
                />
                <Input
                  value={metaValDraft}
                  maxLength={500}
                  placeholder="值（可选）"
                  aria-label="元数据值"
                  className="h-7 text-xs"
                  onChange={(e) => setMetaValDraft(e.target.value)}
                />
              </div>
              <div className="flex items-center justify-between gap-2 pt-1">
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={!p.filtersActive}
                  onClick={() => {
                    p.onClearAllFilters();
                    setFilterOpen(false);
                  }}
                >
                  重置全部
                </Button>
                <Button type="button" size="xs" onClick={applyMetadataFilter}>
                  应用元数据
                </Button>
              </div>
            </div>
          </div>
        </PopoverContent>
      </Popover>

      <div className="shrink-0">
        <ViewToggle value={p.viewMode} onChange={p.onViewModeChange} />
      </div>

      <span role="status" className="hidden shrink-0 text-xs tabular-nums text-muted-foreground xl:inline">
        {p.statusText}
      </span>

      <div className="ml-auto flex shrink-0 items-center gap-2">
        {p.canManage && (
          <>
            <DM.DropdownMenu>
              <DM.DropdownMenuTrigger
                render={
                  <Button variant="outline">
                    导入 <L.ChevronDown data-icon="inline-end" aria-hidden="true" />
                  </Button>
                }
              />
              <DM.DropdownMenuContent align="end" sideOffset={4} className="w-44">
                <DM.DropdownMenuItem onSelect={p.onOpenUrl}>
                  <L.Globe aria-hidden="true" /> URL 导入
                </DM.DropdownMenuItem>
                <DM.DropdownMenuItem onSelect={p.onOpenManual}>
                  <L.FileText aria-hidden="true" /> 手工文档
                </DM.DropdownMenuItem>
                <DM.DropdownMenuItem onSelect={() => p.folderCtrl.open()}>
                  <L.FolderOpen aria-hidden="true" /> 上传文件夹
                </DM.DropdownMenuItem>
                <DM.DropdownMenuItem onSelect={p.onOpenTags}>
                  <L.Tags aria-hidden="true" /> 管理标签
                </DM.DropdownMenuItem>
              </DM.DropdownMenuContent>
            </DM.DropdownMenu>
            <Button aria-busy={p.uploading !== null} onClick={() => p.uploadCtrl.open()}>
              <L.Upload data-icon="inline-start" aria-hidden="true" />
              {p.uploading ? `上传中 ${p.uploading.done}/${p.uploading.total}` : '上传文件'}
            </Button>
            <FileInput
              controller={p.uploadCtrl}
              aria-label="上传文档文件"
              multiple
              className="contents"
              onValueChange={(f, d) => (d.cancel(), p.onFiles([...f]))}
            />
            <FileInput
              controller={p.folderCtrl}
              aria-label="上传文档文件夹"
              directory
              className="contents"
              onValueChange={(f, d) => (d.cancel(), p.onFiles([...f]))}
            />
          </>
        )}
      </div>
    </div>
  );
}

function InlineDocTags(p: {
  baseId: string;
  document: KnowledgeDocument;
  availableTags: readonly string[];
  canManage: boolean;
  onTagFilter?: ((tag: string) => void) | undefined;
}) {
  const update = useUpdateKnowledgeDocument(p.baseId);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');

  const saveTags = (next: string[]) => {
    update.mutate(
      { documentId: p.document.id, patch: { tags: next } },
      {
        onSuccess: () => toastSuccess('标签已更新'),
        onError: toastError,
      },
    );
  };

  const toggleTag = (tag: string) => {
    const exists = p.document.tags.includes(tag);
    const next = exists ? p.document.tags.filter((t) => t !== tag) : [...p.document.tags, tag];
    saveTags(next);
  };

  const addDraftTag = () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    setDraft('');
    if (p.document.tags.includes(trimmed)) return;
    saveTags([...p.document.tags, trimmed]);
  };

  const allChoices = Array.from(new Set([...p.availableTags, ...p.document.tags]));

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1" data-no-marquee>
      {p.document.tags.slice(0, 3).map((tag) => (
        <button
          key={tag}
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            p.onTagFilter?.(tag);
          }}
          className="inline-flex max-w-28 items-center truncate rounded-tag bg-chip px-1.5 py-0.5 text-2xs text-muted-foreground transition-colors duration-150 ease-out-soft hover:bg-hover hover:text-fg outline-none focus-visible:ring-2 focus-visible:ring-ring"
          title={`按标签「${tag}」筛选`}
        >
          {tag}
        </button>
      ))}
      {p.document.tags.length > 3 && (
        <span className="text-2xs text-muted-foreground">+{p.document.tags.length - 3}</span>
      )}
      {p.canManage && (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger
            render={
              <button
                type="button"
                aria-label={`编辑「${p.document.title}」的标签`}
                onClick={(e) => e.stopPropagation()}
                className="inline-flex items-center gap-0.5 rounded-tag border border-dashed border-line px-1.5 py-0.5 text-2xs text-muted-foreground transition-colors duration-150 ease-out-soft hover:border-line-strong hover:bg-hover hover:text-fg outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <L.Plus className="size-2.5" aria-hidden="true" />
                标签
              </button>
            }
          />
          <PopoverContent align="start" className="w-60" onClick={(e) => e.stopPropagation()}>
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-1.5">
                <Input
                  value={draft}
                  maxLength={64}
                  disabled={update.isPending}
                  placeholder="输入新标签回车添加…"
                  aria-label="新增文档标签"
                  className="h-7 flex-1 text-xs"
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addDraftTag();
                    }
                  }}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={update.isPending || !draft.trim()}
                  onClick={addDraftTag}
                >
                  添加
                </Button>
              </div>
              {allChoices.length > 0 ? (
                <ul className="flex max-h-44 flex-col gap-0.5 overflow-y-auto">
                  {allChoices.map((tag) => {
                    const checked = p.document.tags.includes(tag);
                    return (
                      <li key={tag}>
                        <button
                          type="button"
                          disabled={update.isPending}
                          onClick={() => toggleTag(tag)}
                          className={cn(
                            'flex w-full items-center justify-between gap-2 rounded-tag px-2 py-1 text-left text-xs transition-colors duration-150 ease-out-soft outline-none focus-visible:ring-2 focus-visible:ring-ring',
                            checked ? 'bg-selected font-medium text-fg' : 'text-fg hover:bg-hover',
                          )}
                        >
                          <span className="min-w-0 truncate">{tag}</span>
                          {checked ? (
                            <L.Check className="size-3 shrink-0 text-fg" aria-hidden="true" />
                          ) : (
                            <L.X className="size-3 shrink-0 opacity-0" aria-hidden="true" />
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="text-2xs text-muted-foreground">暂无预设标签，直接输入名称即可添加。</p>
              )}
            </div>
          </PopoverContent>
        </Popover>
      )}
    </div>
  );
}

type CollectionProps = {
  baseId: string;
  items: readonly KnowledgeDocument[];
  tagNames: readonly string[];
  caps: Kc.KnowledgeCaps;
  canSelect: boolean;
  selectedIds: ReadonlySet<string>;
  allSelected: boolean;
  onSetAll: (checked: boolean) => void;
  onItemToggle: (id: string, shiftKey: boolean) => void;
  onStartDrag: (e: DragEvent, doc: KnowledgeDocument) => void;
  onOpenViewer: (doc: KnowledgeDocument) => void;
  onTagFilter: (tag: string) => void;
  docMenu: ReturnType<typeof CC.useRowActionsMenu<KnowledgeDocument>>;
  onActionTrigger: (el: HTMLElement | null) => void;
};

function hasDocMenu(caps: Kc.KnowledgeCaps, doc: KnowledgeDocument): boolean {
  return (
    caps.content ||
    (caps.execute && !doc.disabledReason && doc.status !== 'disabled' && doc.currentVersionId !== null) ||
    (doc.status === 'failed' && !doc.currentVersionId)
  );
}

export function DocumentsTableView(p: CollectionProps) {
  const shiftKeyRef = useRef(false);

  return (
    <div className="overflow-x-auto">
      <T.Table aria-label="文档列表">
        <T.TableHeader>
          <T.TableRow>
            {p.canSelect && (
              <T.TableHead className="w-10">
                <Checkbox checked={p.allSelected} onCheckedChange={p.onSetAll} aria-label="选择全部文档" />
              </T.TableHead>
            )}
            <T.TableHead>文档</T.TableHead>
            <T.TableHead className="w-20 text-right">大小</T.TableHead>
            <T.TableHead className="w-16 text-right">分块</T.TableHead>
            <T.TableHead className="w-24">来源</T.TableHead>
            <T.TableHead className="w-24">状态</T.TableHead>
            <T.TableHead className="w-28">更新时间</T.TableHead>
            <T.TableHead className="w-24 text-right">
              <span className="sr-only">操作</span>
            </T.TableHead>
          </T.TableRow>
        </T.TableHeader>
        <T.TableBody>
          {p.items.map((doc) => {
            const fileMeta = Kc.docFileType(doc);
            const FileIcon = fileMeta.icon;
            const showMenu = hasDocMenu(p.caps, doc);
            return (
              <T.TableRow
                key={doc.id}
                data-select-id={doc.id}
                data-selected={p.selectedIds.has(doc.id) || undefined}
                draggable={p.caps.content}
                onDragStart={(e) => p.onStartDrag(e, doc)}
                className="group/docrow"
              >
                {p.canSelect && (
                  <T.TableCell>
                    <Checkbox
                      checked={p.selectedIds.has(doc.id)}
                      onPointerDown={(e) => {
                        shiftKeyRef.current = e.shiftKey;
                      }}
                      onCheckedChange={() => {
                        p.onItemToggle(doc.id, shiftKeyRef.current);
                        shiftKeyRef.current = false;
                      }}
                      aria-label={`选择 ${doc.title}`}
                    />
                  </T.TableCell>
                )}
                <T.TableCell className="max-w-0">
                  <div className="flex min-w-0 items-start gap-2.5">
                    <span
                      title={fileMeta.label}
                      className="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-tag border border-line bg-sunken text-muted-foreground"
                    >
                      <FileIcon className="size-3.5" aria-hidden="true" />
                    </span>
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <ButtonPrimitive
                        className="block w-full truncate text-left font-medium text-fg hover:underline"
                        title={doc.title}
                        onClick={() => p.onOpenViewer(doc)}
                      >
                        {doc.title}
                      </ButtonPrimitive>
                      <InlineDocTags
                        baseId={p.baseId}
                        document={doc}
                        availableTags={p.tagNames}
                        canManage={p.caps.content}
                        onTagFilter={p.onTagFilter}
                      />
                    </div>
                  </div>
                </T.TableCell>
                <T.TableCell className="text-right font-mono text-xs tabular-nums text-muted-foreground">
                  {formatBytes(doc.sizeBytes)}
                </T.TableCell>
                <T.TableCell className="text-right font-mono text-xs tabular-nums text-muted-foreground">
                  {doc.chunkCount}
                </T.TableCell>
                <T.TableCell>
                  <span className="inline-flex rounded-tag bg-sunken px-1.5 py-0.5 text-2xs text-muted-foreground">
                    {Kc.sourceTypeLabel[doc.sourceType]}
                  </span>
                </T.TableCell>
                <T.TableCell>
                  <StatusBadge tone={Kc.documentStatusTone[doc.status]}>
                    {Kc.documentStatusLabel[doc.status]}
                  </StatusBadge>
                </T.TableCell>
                <T.TableCell
                  className="text-xs tabular-nums text-muted-foreground"
                  title={formatDateTime(doc.updatedAt)}
                >
                  {formatRelative(doc.updatedAt)}
                </T.TableCell>
                <T.TableCell>
                  <div className="flex items-center justify-end gap-0.5 transition-opacity duration-150 ease-out-soft [@media(hover:hover)_and_(pointer:fine)]:opacity-0 group-hover/docrow:opacity-100 group-focus-within/docrow:opacity-100 has-focus-visible:opacity-100 has-data-open:opacity-100">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`预览 ${doc.title}`}
                      title="预览"
                      onClick={() => p.onOpenViewer(doc)}
                    >
                      <L.Eye aria-hidden="true" />
                    </Button>
                    {doc.currentVersionId && (
                      <a
                        href={api.knowledgeOriginalUrl(doc.currentVersionId)}
                        download
                        aria-label={`下载 ${doc.title}`}
                        title="下载原件"
                        className={buttonVariants({ variant: 'ghost', size: 'icon-xs' })}
                      >
                        <L.Download aria-hidden="true" />
                      </a>
                    )}
                    {showMenu && (
                      <CC.RowActionTrigger
                        menu={p.docMenu}
                        row={doc}
                        label={`操作 ${doc.title}`}
                        onTrigger={p.onActionTrigger}
                      />
                    )}
                  </div>
                </T.TableCell>
              </T.TableRow>
            );
          })}
        </T.TableBody>
      </T.Table>
    </div>
  );
}

export function DocumentsCardView(p: CollectionProps) {
  const shiftKeyRef = useRef(false);

  return (
    <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,264px),1fr))] gap-3 pt-2">
      {p.items.map((doc) => {
        const fileMeta = Kc.docFileType(doc);
        const FileIcon = fileMeta.icon;
        const selected = p.selectedIds.has(doc.id);
        const showMenu = hasDocMenu(p.caps, doc);
        return (
          <li
            key={doc.id}
            data-select-id={doc.id}
            className={cn('rounded-card', selected && 'ring-2 ring-ring outline-none')}
          >
            <Card
              size="sm"
              hover="shadow"
              draggable={p.caps.content}
              onDragStart={(e) => p.onStartDrag(e, doc)}
              className="group/doccard h-full justify-between"
            >
              <CardContent className="flex min-w-0 flex-1 flex-col gap-2.5">
                <div className="flex items-start gap-2">
                  {p.canSelect && (
                    <Checkbox
                      checked={selected}
                      className="mt-0.5"
                      onPointerDown={(e) => {
                        shiftKeyRef.current = e.shiftKey;
                      }}
                      onCheckedChange={() => {
                        p.onItemToggle(doc.id, shiftKeyRef.current);
                        shiftKeyRef.current = false;
                      }}
                      aria-label={`选择 ${doc.title}`}
                    />
                  )}
                  <span
                    title={fileMeta.label}
                    className="inline-flex size-7 shrink-0 items-center justify-center rounded-icon border border-line bg-sunken text-muted-foreground"
                  >
                    <FileIcon className="size-3.5" aria-hidden="true" />
                  </span>
                  <ButtonPrimitive
                    className="min-w-0 flex-1 line-clamp-2 text-left text-sm font-medium text-fg hover:underline"
                    title={doc.title}
                    onClick={() => p.onOpenViewer(doc)}
                  >
                    {doc.title}
                  </ButtonPrimitive>
                  <StatusBadge tone={Kc.documentStatusTone[doc.status]} className="shrink-0">
                    {Kc.documentStatusLabel[doc.status]}
                  </StatusBadge>
                </div>

                <InlineDocTags
                  baseId={p.baseId}
                  document={doc}
                  availableTags={p.tagNames}
                  canManage={p.caps.content}
                  onTagFilter={p.onTagFilter}
                />

                <div className="mt-auto flex items-center justify-between gap-2 border-t border-line pt-2 text-2xs text-muted-foreground">
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 tabular-nums">
                    <span>{doc.chunkCount} 块</span>
                    <span>·</span>
                    <span>{formatBytes(doc.sizeBytes)}</span>
                    <span>·</span>
                    <span>{Kc.sourceTypeLabel[doc.sourceType]}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <span className="group-hover/doccard:hidden" title={formatDateTime(doc.updatedAt)}>
                      {formatRelative(doc.updatedAt)}
                    </span>
                    <div className="hidden items-center gap-0.5 group-hover/doccard:flex group-focus-within/doccard:flex">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`预览 ${doc.title}`}
                        onClick={() => p.onOpenViewer(doc)}
                      >
                        <L.Eye aria-hidden="true" />
                      </Button>
                      {doc.currentVersionId && (
                        <a
                          href={api.knowledgeOriginalUrl(doc.currentVersionId)}
                          download
                          aria-label={`下载 ${doc.title}`}
                          className={buttonVariants({ variant: 'ghost', size: 'icon-xs' })}
                        >
                          <L.Download aria-hidden="true" />
                        </a>
                      )}
                      {showMenu && (
                        <CC.RowActionTrigger
                          menu={p.docMenu}
                          row={doc}
                          label={`操作 ${doc.title}`}
                          onTrigger={p.onActionTrigger}
                        />
                      )}
                    </div>
                  </div>
                </div>
              </CardContent>
            </Card>
          </li>
        );
      })}
    </ul>
  );
}
