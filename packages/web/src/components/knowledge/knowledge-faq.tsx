import { Download, MessageCircleQuestion, Plus, Upload } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { KnowledgeFaqBatchResult, KnowledgeFaqSummary } from '../../lib/api.js';
import { errorMessage } from '../../lib/api.js';
import { downloadBlob } from '../../lib/browser-files.js';
import {
  useBatchKnowledgeFaqs,
  useDeleteKnowledgeFaq,
  useDrainPages,
  useExportKnowledgeFaqs,
  useKnowledgeFaqs,
  useKnowledgeFolders,
  usePublishKnowledgeFaq,
  useSetKnowledgeFaqStatus,
} from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useDebouncedValue } from '../../lib/use-debounced-value.js';
import { ConfirmDialog } from '../confirm-dialog.js';
import { FilterSelect } from '../filter-select.js';
import { SelectInput } from '../form-fields.js';
import { ListStateBoundary } from '../list-scaffold.js';
import { PageToolbar } from '../page.js';
import { SearchInput } from '../search-input.js';
import { Button } from '../ui/button.js';
import { FaqDialog } from './faq/faq-dialog.js';
import { FaqHistoryDialog } from './faq/faq-history-dialog.js';
import { FaqImportDialog } from './faq/faq-import-dialog.js';
import { FaqBatchBar, FaqItemRow } from './faq/faq-item-row.js';
import { FaqPublishDialog } from './faq/faq-publish-dialog.js';
import { FAQ_BATCH_LIMIT } from './faq/faq-shared.js';
import { FaqTest } from './faq/faq-test.js';
import { parseKnowledgeDocumentStatusFilter, treeFolders } from './knowledge-shared.js';

export function FaqTab({
  baseId,
  caps,
}: {
  baseId: string;
  caps: { content: boolean; publish: boolean; execute: boolean; import: boolean; export: boolean };
}) {
  const [query, setQuery] = useState('');
  const settledQuery = useDebouncedValue(query.trim(), 300);
  const [status, setStatus] = useState<'all' | KnowledgeFaqSummary['status']>('all');
  const applyStatus = (next: string): void => {
    const value = parseKnowledgeDocumentStatusFilter(next);
    if (value !== undefined) setStatus(value);
  };
  const [folder, setFolder] = useState('all');
  const [recommended, setRecommended] = useState('all');
  const folders = useKnowledgeFolders(baseId);
  const faqs = useKnowledgeFaqs(baseId, {
    ...(settledQuery === '' ? {} : { q: settledQuery }),
    ...(status === 'all' ? {} : { status }),
    ...(folder === 'all' ? {} : { folderId: folder }),
    ...(recommended === 'all' ? {} : { isRecommended: recommended === 'true' }),
  });
  useDrainPages(faqs);
  const items = faqs.data?.pages.flatMap((page) => page.items) ?? [];
  const publish = usePublishKnowledgeFaq(baseId);
  const setStatusMutation = useSetKnowledgeFaqStatus(baseId);
  const remove = useDeleteKnowledgeFaq(baseId);
  const exporter = useExportKnowledgeFaqs();
  const [editing, setEditing] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [importing, setImporting] = useState(false);
  const [deleting, setDeleting] = useState<KnowledgeFaqSummary | null>(null);
  const [publishing, setPublishing] = useState<KnowledgeFaqSummary | null>(null);
  const [historying, setHistorying] = useState<KnowledgeFaqSummary | null>(null);
  const [exportVersion, setExportVersion] = useState<'published' | 'draft'>('published');
  const batch = useBatchKnowledgeFaqs(baseId);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [batchDeleting, setBatchDeleting] = useState(false);
  const pending =
    publish.isPending || setStatusMutation.isPending || exporter.isPending || batch.isPending;

  const toggleSelected = (id: string): void => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const selectedItems = items.filter((item) => selectedIds.has(item.id));
  useEffect(() => {
    setSelectedIds((current) => {
      const visible = new Set(items.map((item) => item.id));
      const next = new Set([...current].filter((id) => visible.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [items]);

  const runBatch = async (
    action: 'enable' | 'disable' | 'delete',
    successText: string,
  ): Promise<void> => {
    if (selectedItems.length === 0) return;
    const targets = selectedItems.map((item) => ({ documentId: item.id }));
    const results: KnowledgeFaqBatchResult['results'] = [];
    for (let index = 0; index < targets.length; index += FAQ_BATCH_LIMIT) {
      try {
        const result = await batch.mutateAsync({
          action,
          items: targets.slice(index, index + FAQ_BATCH_LIMIT),
        });
        results.push(...result.results);
      } catch (reason) {
        const failedSoFar = results.filter((item) => item.status === 'failed').length;
        toastError(
          results.length === 0
            ? reason
            : `批量操作中断：已返回 ${results.length} 条${failedSoFar > 0 ? `（失败 ${failedSoFar} 条）` : ''}，${errorMessage(reason)}`,
        );
        return;
      }
    }
    const failed = results.filter((item) => item.status === 'failed');
    if (failed.length === 0) {
      setSelectedIds(new Set());
      toastSuccess(successText);
      return;
    }
    toastError(`${failed.length} 条失败：${failed[0]?.message ?? failed[0]?.code ?? '未知原因'}`);
  };

  const download = (format: 'json' | 'csv'): void => {
    exporter.mutate(
      { baseId, format, version: exportVersion },
      {
        onSuccess: (blob) => downloadBlob(blob, `faqs-${exportVersion}.${format}`),
        onError: toastError,
      },
    );
  };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <PageToolbar>
        <div className="flex flex-wrap items-center gap-3">
          <FilterSelect
            label="按 FAQ 状态筛选"
            value={status}
            onValueChange={applyStatus}
            options={[
              { value: 'all', label: '全部状态' },
              { value: 'ready', label: '可召回' },
              { value: 'pending', label: '未发布草稿' },
              { value: 'disabled', label: '已停用' },
            ]}
            className="w-36"
          />
          <FilterSelect
            label="按推荐筛选"
            value={recommended}
            onValueChange={setRecommended}
            options={[
              { value: 'all', label: '全部推荐状态' },
              { value: 'true', label: '推荐' },
              { value: 'false', label: '不推荐' },
            ]}
            className="w-36"
          />
          {folders.data && folders.data.length > 0 ? (
            <SelectInput
              aria-label="按 FAQ 目录筛选"
              triggerClassName="w-36"
              value={folder}
              onValueChange={setFolder}
              options={[
                { value: 'all', label: '全部目录' },
                ...treeFolders(folders.data).map((item) => ({
                  value: item.id,
                  label: `${'　'.repeat(item.depth)}${item.label}`,
                })),
              ]}
            />
          ) : null}
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <SearchInput
            label="搜索 FAQ"
            placeholder="搜索标准问…"
            value={query}
            onChange={setQuery}
            className="min-w-40 flex-1 sm:w-56 sm:flex-none"
          />
          {caps.import || caps.publish ? (
            <Button variant="outline" onClick={() => setImporting(true)}>
              <Upload data-icon="inline-start" aria-hidden="true" />
              {caps.import ? '导入' : '批次发布'}
            </Button>
          ) : null}
          {caps.export ? (
            <>
              <SelectInput
                aria-label="导出 FAQ 版本"
                triggerClassName="w-28"
                value={exportVersion}
                onValueChange={(next) => {
                  if (next === 'published' || next === 'draft') setExportVersion(next);
                }}
                options={[
                  { value: 'published', label: '已发布' },
                  { value: 'draft', label: '草稿' },
                ]}
              />
              {(['json', 'csv'] as const).map((format) => (
                <Button
                  key={format}
                  variant="outline"
                  disabled={exporter.isPending}
                  aria-busy={exporter.isPending}
                  onClick={() => download(format)}
                >
                  <Download data-icon="inline-start" aria-hidden="true" /> {format.toUpperCase()}
                </Button>
              ))}
            </>
          ) : null}
          {caps.content ? (
            <Button onClick={() => setCreating(true)}>
              <Plus data-icon="inline-start" aria-hidden="true" /> 新建 FAQ
            </Button>
          ) : null}
        </div>
      </PageToolbar>

      {caps.content && selectedItems.length > 0 ? (
        <FaqBatchBar
          selectedCount={selectedItems.length}
          pending={batch.isPending}
          onEnable={() => void runBatch('enable', 'FAQ 已批量启用')}
          onDisable={() => void runBatch('disable', 'FAQ 已批量停用')}
          onDelete={() => setBatchDeleting(true)}
          onClear={() => setSelectedIds(new Set())}
        />
      ) : null}

      <ListStateBoundary
        isLoading={faqs.isPending}
        error={faqs.error}
        onRetry={() => void faqs.refetch()}
        loadingRows={4}
        isEmpty={faqs.isSuccess && items.length === 0}
        isFiltered={settledQuery !== ''}
        activeFilters={
          settledQuery === ''
            ? undefined
            : [{ key: 'q', label: '关键词', value: settledQuery, onRemove: () => setQuery('') }]
        }
        empty={{
          icon: <MessageCircleQuestion aria-hidden="true" />,
          title: '整理高频问答 FAQ',
          description: '新建或导入 FAQ，发布后可被专家精准召回。',
          action: caps.content ? (
            <Button onClick={() => setCreating(true)}>
              <Plus data-icon="inline-start" aria-hidden="true" /> 新建 FAQ
            </Button>
          ) : undefined,
          footer: caps.content ? undefined : '当前账户没有维护 FAQ 的权限。',
        }}
        filteredEmpty={{
          title: '没有匹配的 FAQ',
          action: (
            <Button variant="outline" size="sm" onClick={() => setQuery('')}>
              清除搜索
            </Button>
          ),
        }}
      >
        <ul className="flex flex-col">
          {items.map((item) => (
            <FaqItemRow
              key={item.id}
              item={item}
              caps={caps}
              pending={pending}
              selected={selectedIds.has(item.id)}
              onToggleSelect={() => toggleSelected(item.id)}
              onEdit={() => setEditing(item.id)}
              onHistory={() => setHistorying(item)}
              onPublish={() => setPublishing(item)}
              onToggleStatus={() =>
                setStatusMutation.mutate(
                  { documentId: item.id, enabled: item.status === 'disabled' },
                  {
                    onSuccess: () =>
                      toastSuccess(item.status === 'disabled' ? 'FAQ 已启用' : 'FAQ 已停用'),
                    onError: toastError,
                  },
                )
              }
              onDelete={() => setDeleting(item)}
            />
          ))}
        </ul>
      </ListStateBoundary>

      {faqs.hasNextPage ? (
        <Button
          variant="outline"
          size="sm"
          className="self-start"
          disabled={faqs.isFetchingNextPage}
          aria-busy={faqs.isFetchingNextPage}
          onClick={() => void faqs.fetchNextPage()}
        >
          {faqs.isFetchingNextPage ? '加载中…' : '加载更多 FAQ'}
        </Button>
      ) : null}

      {caps.execute ? <FaqTest baseId={baseId} /> : null}

      {creating || editing ? (
        <FaqDialog
          baseId={baseId}
          {...(editing ? { documentId: editing } : {})}
          folders={folders.data ?? []}
          initialFolderId={null}
          onClose={() => {
            setCreating(false);
            setEditing(null);
          }}
        />
      ) : null}
      {publishing ? (
        <FaqPublishDialog
          baseId={baseId}
          documentId={publishing.id}
          canExecute={caps.execute}
          onClose={() => setPublishing(null)}
        />
      ) : null}
      {historying ? (
        <FaqHistoryDialog
          baseId={baseId}
          canPublish={caps.publish}
          item={historying}
          onClose={() => setHistorying(null)}
        />
      ) : null}
      {importing ? (
        <FaqImportDialog
          baseId={baseId}
          canImport={caps.import}
          canPublish={caps.publish}
          canExecute={caps.execute}
          onClose={() => setImporting(false)}
        />
      ) : null}
      {batchDeleting ? (
        <ConfirmDialog
          open
          title="批量删除 FAQ"
          description={`将删除选中的 ${selectedItems.length} 条 FAQ 及其版本与索引。此操作不可撤销。`}
          confirmLabel="删除"
          confirmDisabled={batch.isPending}
          onClose={() => setBatchDeleting(false)}
          onConfirm={async () => {
            await runBatch('delete', 'FAQ 已批量删除');
          }}
        />
      ) : null}
      {deleting ? (
        <ConfirmDialog
          open
          title="删除 FAQ"
          description={`将删除「${deleting.faq?.question ?? deleting.title}」及其版本与索引。此操作不可撤销。`}
          confirmLabel="删除"
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            await remove.mutateAsync(deleting.id);
            toastSuccess('FAQ 已删除');
          }}
        />
      ) : null}
    </div>
  );
}
