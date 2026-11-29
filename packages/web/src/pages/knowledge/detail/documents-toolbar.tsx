import type { KnowledgeDocument } from '@agentport/shared';
import { ChevronDown, FileText, FolderOpen, Search, Tags, Upload } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { FilterSelect } from '../../../components/filter-select.js';
import {
  documentStatusLabel,
  parseKnowledgeDocumentStatusFilter,
} from '../../../components/knowledge/knowledge-shared.js';
import { PageToolbar } from '../../../components/page.js';
import { SearchInput } from '../../../components/search-input.js';
import type { EmptyFilterChip } from '../../../components/states.js';
import { Button } from '../../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../../components/ui/dropdown-menu.js';
import { FileInput, type FileInputController } from '../../../components/ui/file-input.js';
import type { KnowledgeTag } from '../../../lib/api.js';
import type { KnowledgeCaps } from './shared.js';

export type DocumentSort = 'updated' | 'created' | 'title';
export type DocumentSearchPatch = {
  q?: string | undefined;
  status?: KnowledgeDocument['status'] | undefined;
  tag?: string | undefined;
  sort?: DocumentSort | undefined;
  folder?: string | undefined;
};

export function useDebouncedSearchQuery(
  query: string,
  onSearchChange: (patch: DocumentSearchPatch, replace?: boolean) => void,
) {
  const [queryDraft, setQueryDraft] = useState(query);
  const [composing, setComposing] = useState(false);
  const lastSyncedQuery = useRef(query);
  const searchBoxRef = useRef<HTMLDivElement>(null);
  const onSearchChangeRef = useRef(onSearchChange);
  onSearchChangeRef.current = onSearchChange;

  useEffect(() => {
    const node = searchBoxRef.current;
    if (!node) return;
    const onStart = () => setComposing(true);
    const onEnd = () => setComposing(false);
    node.addEventListener('compositionstart', onStart);
    node.addEventListener('compositionend', onEnd);
    return () => {
      node.removeEventListener('compositionstart', onStart);
      node.removeEventListener('compositionend', onEnd);
    };
  }, []);

  useEffect(() => {
    if (query === lastSyncedQuery.current) return;
    lastSyncedQuery.current = query;
    setQueryDraft(query);
  }, [query]);

  useEffect(() => {
    if (composing) return;
    const trimmed = queryDraft.trim();
    if (trimmed === lastSyncedQuery.current) return;
    const timer = window.setTimeout(() => {
      lastSyncedQuery.current = trimmed;
      onSearchChangeRef.current({ q: trimmed === '' ? undefined : trimmed }, true);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [queryDraft, composing]);

  const resetDraft = () => {
    lastSyncedQuery.current = '';
    setQueryDraft('');
  };

  return { queryDraft, setQueryDraft, searchBoxRef, resetDraft };
}

export function buildDocumentActiveFilters({
  folderId,
  folderOptions,
  status,
  tag,
  settledQuery,
  onFolderChange,
  onSearchChange,
  onClearQuery,
}: {
  folderId: string | undefined;
  folderOptions: Array<{ id: string; label: string }>;
  status: 'all' | KnowledgeDocument['status'];
  tag: string;
  settledQuery: string;
  onFolderChange: (folderId: string | undefined) => void;
  onSearchChange: (patch: DocumentSearchPatch, replace?: boolean) => void;
  onClearQuery: () => void;
}): EmptyFilterChip[] {
  return [
    ...(folderId !== undefined
      ? [
          {
            key: 'folder',
            label: '文件夹',
            value:
              folderOptions.find((o) => o.id === folderId)?.label ??
              (folderId === 'null' ? '未分类' : folderId),
            onRemove: () => onFolderChange(undefined),
          },
        ]
      : []),
    ...(status !== 'all'
      ? [
          {
            key: 'status',
            label: '状态',
            value: documentStatusLabel[status],
            onRemove: () => onSearchChange({ status: undefined }, true),
          },
        ]
      : []),
    ...(tag !== 'all'
      ? [
          {
            key: 'tag',
            label: '标签',
            value: tag,
            onRemove: () => onSearchChange({ tag: undefined }, true),
          },
        ]
      : []),
    ...(settledQuery !== ''
      ? [{ key: 'q', label: '关键词', value: settledQuery, onRemove: onClearQuery }]
      : []),
  ];
}

export function DocumentsToolbar({
  caps,
  status,
  tag,
  sort,
  tags,
  tagsError,
  onRetryTags,
  documentCount,
  documentsPending,
  hasNextPage,
  queryDraft,
  onQueryDraftChange,
  searchBoxRef,
  uploading,
  uploadController,
  folderController,
  onFiles,
  onSearchChange,
  onManageTags,
  onOpenManual,
  onOpenUrl,
}: {
  caps: KnowledgeCaps;
  status: 'all' | KnowledgeDocument['status'];
  tag: string;
  sort: DocumentSort | undefined;
  tags: KnowledgeTag[] | undefined;
  tagsError: boolean;
  onRetryTags: () => void;
  documentCount: number;
  documentsPending: boolean;
  hasNextPage: boolean;
  queryDraft: string;
  onQueryDraftChange: (value: string) => void;
  searchBoxRef: React.RefObject<HTMLDivElement | null>;
  uploading: { done: number; total: number } | null;
  uploadController: FileInputController;
  folderController: FileInputController;
  onFiles: (files: File[]) => void;
  onSearchChange: (patch: DocumentSearchPatch, replace?: boolean) => void;
  onManageTags: () => void;
  onOpenManual: () => void;
  onOpenUrl: () => void;
}) {
  return (
    <PageToolbar>
      <div className="flex min-w-0 flex-wrap items-center gap-3">
        <FilterSelect
          label="按状态筛选"
          value={status}
          onValueChange={(next) => {
            const value = parseKnowledgeDocumentStatusFilter(next);
            if (value !== undefined) {
              onSearchChange({ status: value === 'all' ? undefined : value }, true);
            }
          }}
          options={[
            { value: 'all', label: '全部状态' },
            ...Object.entries(documentStatusLabel).map(([value, label]) => ({ value, label })),
          ]}
          className="w-36"
        />
        {tags && tags.length > 0 ? (
          <FilterSelect
            label="按标签筛选"
            value={tag}
            onValueChange={(next) =>
              onSearchChange({ tag: next === 'all' ? undefined : next }, true)
            }
            options={[
              { value: 'all', label: '全部标签' },
              ...tags.map((item) => ({ value: item.name, label: item.name })),
            ]}
            className="w-36"
          />
        ) : null}
        <FilterSelect
          label="按排序展示文档"
          value={sort ?? 'created'}
          onValueChange={(next) =>
            onSearchChange(
              { sort: next === 'updated' || next === 'title' ? next : undefined },
              true,
            )
          }
          options={[
            { value: 'updated', label: '最近更新' },
            { value: 'created', label: '最近创建' },
            { value: 'title', label: '名称' },
          ]}
          className="w-32"
        />
        {tagsError ? (
          <Button variant="link" size="xs" onClick={onRetryTags}>
            标签没有加载出来，重试
          </Button>
        ) : null}
        {caps.content ? (
          <Button variant="ghost" size="sm" onClick={onManageTags}>
            <Tags data-icon="inline-start" aria-hidden="true" /> 管理标签
          </Button>
        ) : null}
        <span role="status" className="text-xs text-muted-foreground">
          {documentsPending
            ? '加载中…'
            : hasNextPage
              ? `已加载 ${documentCount} 个文档`
              : `共 ${documentCount} 个文档`}
        </span>
      </div>
      <div
        ref={searchBoxRef}
        className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2"
      >
        <SearchInput
          label="搜索文档"
          placeholder="搜索文档…"
          value={queryDraft}
          onChange={onQueryDraftChange}
          className="min-w-40 flex-1 sm:w-56 sm:flex-none"
        />
        {caps.content ? (
          <>
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button variant="outline" disabled={uploading !== null}>
                    导入
                    <ChevronDown data-icon="inline-end" aria-hidden="true" />
                  </Button>
                }
              />
              <DropdownMenuContent align="end" sideOffset={4} className="w-44">
                <DropdownMenuGroup>
                  <DropdownMenuItem onSelect={() => folderController.open()}>
                    <FolderOpen /> 上传文件夹
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={onOpenManual}>
                    <FileText /> 手写文档
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={onOpenUrl}>
                    <Search /> 导入网址
                  </DropdownMenuItem>
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button
              disabled={uploading !== null}
              aria-busy={uploading !== null}
              onClick={() => uploadController.open()}
            >
              <Upload data-icon="inline-start" aria-hidden="true" />
              {uploading ? `上传中 ${uploading.done}/${uploading.total}` : '上传文件'}
            </Button>
            <FileInput
              controller={uploadController}
              aria-label="上传文档文件"
              multiple
              disabled={uploading !== null}
              className="contents"
              onValueChange={(files, details) => {
                details.cancel();
                onFiles([...files]);
              }}
            />
            <FileInput
              controller={folderController}
              aria-label="上传文档文件夹"
              directory
              disabled={uploading !== null}
              className="contents"
              onValueChange={(files, details) => {
                details.cancel();
                onFiles([...files]);
              }}
            />
          </>
        ) : null}
      </div>
    </PageToolbar>
  );
}
