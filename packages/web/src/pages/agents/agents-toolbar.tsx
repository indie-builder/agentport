import { AGENT_ROLES } from '@agentport/shared';
import { EllipsisVertical, Plus, Star, Upload } from 'lucide-react';
import type { RefObject } from 'react';
import { FilterPopover } from '../../components/filter-popover.js';
import { FilterSelect } from '../../components/filter-select.js';
import { PageHeader, PageToolbar } from '../../components/page.js';
import { SearchInput } from '../../components/search-input.js';
import type { EmptyFilterChip } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { FileInput, type FileInputController } from '../../components/ui/file-input.js';

export type AgentsSearchPatch = {
  q?: string | undefined;
  lifecycle?: 'active' | 'archived' | 'deleted' | undefined;
  status?: 'all' | 'enabled' | 'disabled' | undefined;
  role?: (typeof AGENT_ROLES)[number] | undefined;
  tag?: string | undefined;
  favorite?: '1' | undefined;
  sort?: 'newest' | 'name' | undefined;
  order?: 'recent' | undefined;
};

export function buildActiveFilters(
  params: {
    query: string;
    lifecycle: 'active' | 'archived' | 'deleted';
    status: 'all' | 'enabled' | 'disabled';
    role: string;
    tag: string;
    favoriteOnly: boolean;
  },
  onUpdateSearch: (patch: AgentsSearchPatch, replace?: boolean) => void,
): EmptyFilterChip[] {
  const { query, lifecycle, status, role, tag, favoriteOnly } = params;
  const items: (EmptyFilterChip | null)[] = [
    query.trim()
      ? {
          key: 'q',
          label: '关键词',
          value: query.trim(),
          onRemove: () => onUpdateSearch({ q: undefined }, true),
        }
      : null,
    lifecycle !== 'active'
      ? {
          key: 'lifecycle',
          label: '生命周期',
          value: lifecycle === 'archived' ? '已归档' : '已删除',
          onRemove: () => onUpdateSearch({ lifecycle: undefined }),
        }
      : null,
    lifecycle === 'active' && status !== 'enabled'
      ? {
          key: 'status',
          label: '状态',
          value: status === 'all' ? '全部' : '已停用',
          onRemove: () => onUpdateSearch({ status: undefined }),
        }
      : null,
    role
      ? {
          key: 'role',
          label: '角色',
          value: role,
          onRemove: () => onUpdateSearch({ role: undefined }),
        }
      : null,
    tag
      ? {
          key: 'tag',
          label: '标签',
          value: tag,
          onRemove: () => onUpdateSearch({ tag: undefined }),
        }
      : null,
    favoriteOnly
      ? {
          key: 'favorite',
          label: '收藏',
          value: '仅看收藏',
          onRemove: () => onUpdateSearch({ favorite: undefined }),
        }
      : null,
  ];
  return items.filter((item): item is EmptyFilterChip => item !== null);
}

export function AgentsHeader({
  canCreate,
  canImport,
  importing,
  importController,
  createButtonRef,
  moreTriggerRef,
  onCreateClick,
  onImportOpen,
  onImportFile,
  onPendingImport,
}: {
  canCreate: boolean;
  canImport: boolean;
  importing: boolean;
  importController: FileInputController;
  createButtonRef: RefObject<HTMLButtonElement | null>;
  moreTriggerRef: RefObject<HTMLButtonElement | null>;
  onCreateClick: (trigger: HTMLElement) => void;
  onImportOpen: () => void;
  onImportFile: (file: File) => void;
  onPendingImport: (file: File) => void;
}) {
  return (
    <PageHeader
      title="找专家"
      actions={
        <>
          <FileInput
            controller={importController}
            aria-label="导入专家文件"
            accept="application/zip,.zip,text/markdown,.md"
            disabled={importing}
            className="contents"
            onValueChange={(files, details) => {
              details.cancel();
              const file = files[0];
              if (!file) return;
              if (file.name.toLowerCase().endsWith('.md')) onImportFile(file);
              else onPendingImport(file);
            }}
          />
          <Button
            ref={createButtonRef}
            disabled={importing}
            {...(canCreate ? {} : { className: 'hidden' })}
            onClick={(event) => onCreateClick(event.currentTarget)}
          >
            <Plus data-icon="inline-start" /> 新建专家
          </Button>
          {canCreate && canImport ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    ref={moreTriggerRef}
                    variant="ghost"
                    size="icon"
                    aria-label="更多操作"
                    title="更多操作"
                    disabled={importing}
                    aria-busy={importing}
                  >
                    <EllipsisVertical aria-hidden="true" />
                  </Button>
                }
              />
              <DropdownMenuContent align="end" sideOffset={4}>
                <DropdownMenuGroup>
                  <DropdownMenuItem
                    title="导入专家 ZIP 或 agent.md"
                    disabled={importing}
                    onSelect={onImportOpen}
                  >
                    <Upload aria-hidden="true" />
                    {importing ? '导入中…' : '导入专家'}
                  </DropdownMenuItem>
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </>
      }
    />
  );
}

export function AgentsToolbar({
  query,
  lifecycle,
  status,
  role,
  tag,
  favoriteOnly,
  sort,
  hasRoleData,
  tagOptions,
  onUpdateSearch,
}: {
  query: string;
  lifecycle: 'active' | 'archived' | 'deleted';
  status: 'all' | 'enabled' | 'disabled';
  role: string;
  tag: string;
  favoriteOnly: boolean;
  sort: 'newest' | 'name' | 'recent';
  hasRoleData: boolean;
  tagOptions: readonly string[];
  onUpdateSearch: (patch: AgentsSearchPatch, replace?: boolean) => void;
}) {
  const activeFilterCount =
    (lifecycle !== 'active' ? 1 : 0) +
    (status !== 'enabled' ? 1 : 0) +
    (role !== '' ? 1 : 0) +
    (tag !== '' ? 1 : 0);

  return (
    <PageToolbar>
      <SearchInput
        label="搜索专家"
        inputId="agents-search"
        placeholder="搜索专家…"
        value={query}
        onChange={(next) => onUpdateSearch({ q: next || undefined }, true)}
        className="w-56 min-w-0"
      />
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <FilterPopover activeCount={activeFilterCount}>
          <FilterSelect
            value={lifecycle}
            onValueChange={(next) => {
              if (next === 'active' || next === 'archived' || next === 'deleted') {
                onUpdateSearch({ lifecycle: next === 'active' ? undefined : next });
              }
            }}
            options={[
              { value: 'active', label: '进行中' },
              { value: 'archived', label: '已归档' },
              { value: 'deleted', label: '已删除' },
            ]}
            label="按生命周期筛选"
            className="w-full"
          />
          <FilterSelect
            value={status}
            onValueChange={(next) => {
              if (next === 'all' || next === 'enabled' || next === 'disabled') {
                onUpdateSearch({ status: next === 'enabled' ? undefined : next });
              }
            }}
            options={[
              { value: 'enabled', label: '已启用' },
              { value: 'all', label: '全部' },
              { value: 'disabled', label: '已停用' },
            ]}
            label="按启用状态筛选"
            className="w-full"
          />
          {hasRoleData ? (
            <FilterSelect
              value={role}
              onValueChange={(next) => {
                if (next === '' || AGENT_ROLES.includes(next as (typeof AGENT_ROLES)[number])) {
                  onUpdateSearch({
                    role: next === '' ? undefined : (next as (typeof AGENT_ROLES)[number]),
                  });
                }
              }}
              options={[
                { value: '', label: '全部角色' },
                ...AGENT_ROLES.map((item) => ({ value: item, label: item })),
              ]}
              label="按角色筛选"
              className="w-full"
            />
          ) : null}
          <FilterSelect
            value={tag}
            onValueChange={(next) => onUpdateSearch({ tag: next === '' ? undefined : next })}
            options={[
              { value: '', label: '全部标签' },
              ...tagOptions.map((item) => ({ value: item, label: item })),
            ]}
            label="按标签筛选"
            className="w-full"
          />
        </FilterPopover>
        <Button
          variant={favoriteOnly ? 'secondary' : 'outline'}
          aria-pressed={favoriteOnly}
          onClick={() => onUpdateSearch({ favorite: favoriteOnly ? undefined : '1' })}
        >
          <Star data-icon="inline-start" className={favoriteOnly ? 'fill-current' : undefined} />
          收藏
        </Button>
        <FilterSelect
          value={sort}
          onValueChange={(next) => {
            if (next !== 'newest' && next !== 'name' && next !== 'recent') return;
            onUpdateSearch(
              next === 'recent'
                ? { sort: undefined, order: 'recent' }
                : { order: undefined, sort: next === 'newest' ? undefined : next },
            );
          }}
          options={[
            { value: 'newest', label: '最新创建' },
            { value: 'recent', label: '最近使用' },
            { value: 'name', label: '名称排序' },
          ]}
          label="专家排序"
          className="w-32"
        />
      </div>
    </PageToolbar>
  );
}
