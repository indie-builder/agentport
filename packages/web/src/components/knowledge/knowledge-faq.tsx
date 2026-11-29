import { ToolbarButton } from '@ui-sdk/react/toolbar';
import {
  Download,
  MessageCircleQuestion,
  Pencil,
  Plus,
  Search,
  Trash2,
  Upload,
} from 'lucide-react';
import { useState } from 'react';
import type { KnowledgeFaqBatchResult, KnowledgeFaqSummary } from '../../lib/api.js';
import { errorMessage } from '../../lib/api.js';
import { downloadBlob } from '../../lib/browser-files.js';
import * as Q from '../../lib/queries.js';
import { buildFilterChips } from '../../lib/search.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useDebouncedValue } from '../../lib/use-debounced-value.js';
import { CursorListFooter } from '../cursor-list-footer.js';
import { FilterSelect } from '../filter-select.js';
import { SelectInput } from '../form-fields.js';
import {
  ActionConfirm,
  ListStateBoundary,
  MappedStatusBadge,
  type StatusMapEntry,
  useActionConfirm,
} from '../list-scaffold.js';
import { PageSection, PageToolbar } from '../page.js';
import { SearchInput } from '../search-input.js';
import { StatusBadge } from '../status-badge.js';
import { Button, buttonVariants } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { FaqDialog, FaqHistoryDialog, FaqPublishDialog } from './faq/faq-dialog.js';
import { FaqImportDialog } from './faq/faq-import-dialog.js';
import {
  KnowledgeSearchResults,
  RetrievalOptionControls,
  type RetrievalOptionValues,
} from './knowledge-search.js';
import {
  documentStatusLabel,
  onToast,
  parseKnowledgeDocumentStatusFilter,
  SelectionToolbar,
  treeFolders,
  useSelection,
} from './knowledge-shared.js';

const FAQ_BATCH_LIMIT = 100;
const faqStatus = (i: KnowledgeFaqSummary) =>
  i.status === 'failed' || i.status === 'processing' || i.status === 'disabled'
    ? i.status
    : i.status === 'pending'
      ? 'draft'
      : i.currentVersionId
        ? 'published'
        : 'draft';

const faqStatusMap: Record<ReturnType<typeof faqStatus>, StatusMapEntry> = {
  published: { label: '已发布', tone: 'success' },
  draft: { label: '未发布草稿', tone: 'warn' },
  disabled: { label: '已停用', tone: 'outline' },
  processing: { label: '解析中', tone: 'warn' },
  failed: { label: '失败', tone: 'danger' },
};
const statusOpts = [
  { value: 'all', label: '全部状态' },
  { value: 'ready', label: '可召回' },
  { value: 'pending', label: '未发布草稿' },
  { value: 'disabled', label: '已停用' },
];
const recOpts = [
  { value: 'all', label: '全部推荐状态' },
  { value: 'true', label: '推荐' },
  { value: 'false', label: '不推荐' },
];
const verOpts = [
  { value: 'published', label: '已发布' },
  { value: 'draft', label: '草稿' },
];

function FaqTest({ baseId }: { baseId: string }) {
  const [draft, setDraft] = useState('');
  const [term, setTerm] = useState('');
  const [opts, setOpts] = useState<RetrievalOptionValues>({ rerank: true, minVectorScore: 0.3 });
  const result = Q.useKnowledgeFaqTest(baseId, {
    q: term,
    rerank: opts.rerank ?? true,
    minVectorScore: opts.minVectorScore ?? 0.3,
    ...opts,
  });

  return (
    <PageSection title="命中测试" divided>
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          const next = draft.trim();
          if (next === term) {
            if (next !== '') void result.refetch();
            return;
          }
          setTerm(next);
        }}
      >
        <SearchInput
          label="FAQ 命中测试"
          placeholder="输入用户问法…"
          value={draft}
          onChange={setDraft}
          className="min-w-48 flex-1 sm:max-w-md"
        />
        <RetrievalOptionControls
          idPrefix="faq-test"
          value={opts}
          onChange={(patch) => setOpts((c) => ({ ...c, ...patch }))}
        />
        <Button type="submit" disabled={draft.trim() === ''}>
          <Search data-icon="inline-start" aria-hidden="true" /> 测试
        </Button>
      </form>
      {term === '' ? null : (
        <ListStateBoundary
          isLoading={result.isPending}
          error={result.error}
          onRetry={() => void result.refetch()}
          loadingRows={2}
          isEmpty={false}
        >
          {result.data ? (
            <KnowledgeSearchResults result={result.data} emptyTitle="没有命中 FAQ" />
          ) : null}
        </ListStateBoundary>
      )}
    </PageSection>
  );
}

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
  const [folder, setFolder] = useState('all');
  const [recommended, setRecommended] = useState('all');
  const folders = Q.useKnowledgeFolders(baseId);
  const faqs = Q.useKnowledgeFaqs(baseId, {
    ...(settledQuery === '' ? {} : { q: settledQuery }),
    ...(status === 'all' ? {} : { status }),
    ...(folder === 'all' ? {} : { folderId: folder }),
    ...(recommended === 'all' ? {} : { isRecommended: recommended === 'true' }),
  });
  Q.useDrainPages(faqs);
  const items = faqs.data?.pages.flatMap((p) => p.items) ?? [];
  const publish = Q.usePublishKnowledgeFaq(baseId);
  const setStatusMut = Q.useSetKnowledgeFaqStatus(baseId);
  const remove = Q.useDeleteKnowledgeFaq(baseId);
  const exporter = Q.useExportKnowledgeFaqs();
  const batch = Q.useBatchKnowledgeFaqs(baseId);
  const [editing, setEditing] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [importing, setImporting] = useState(false);
  const [publishing, setPublishing] = useState<KnowledgeFaqSummary | null>(null);
  const [historying, setHistorying] = useState<KnowledgeFaqSummary | null>(null);
  const [exportVersion, setExportVersion] = useState<'published' | 'draft'>('published');
  const { selectedIds, selectedItems, toggleOne, clearSelection } = useSelection(items);
  const pending =
    publish.isPending || setStatusMut.isPending || exporter.isPending || batch.isPending;

  const runBatch = async (action: 'enable' | 'disable' | 'delete', successText: string) => {
    if (selectedItems.length === 0) return;
    const targets = selectedItems.map((i) => ({ documentId: i.id }));
    const results: KnowledgeFaqBatchResult['results'] = [];
    for (let i = 0; i < targets.length; i += FAQ_BATCH_LIMIT) {
      try {
        results.push(
          ...(await batch.mutateAsync({ action, items: targets.slice(i, i + FAQ_BATCH_LIMIT) }))
            .results,
        );
      } catch (reason) {
        const failed = results.filter((r) => r.status === 'failed').length;
        toastError(
          results.length === 0
            ? reason
            : `批量操作中断：已返回 ${results.length} 条${failed > 0 ? `（失败 ${failed} 条）` : ''}，${errorMessage(reason)}`,
        );
        return;
      }
    }
    const failed = results.filter((r) => r.status === 'failed');
    if (failed.length === 0) {
      clearSelection();
      toastSuccess(successText);
    } else
      toastError(`${failed.length} 条失败：${failed[0]?.message ?? failed[0]?.code ?? '未知原因'}`);
  };

  const deleteConfirm = useActionConfirm<KnowledgeFaqSummary>(async (item) => {
    await remove.mutateAsync(item.id);
    toastSuccess('FAQ 已删除');
  });
  const batchDeleteConfirm = useActionConfirm<number>(async () =>
    runBatch('delete', 'FAQ 已批量删除'),
  );
  const download = (format: 'json' | 'csv') =>
    exporter.mutate(
      { baseId, format, version: exportVersion },
      {
        onSuccess: (blob) => downloadBlob(blob, `faqs-${exportVersion}.${format}`),
        onError: toastError,
      },
    );

  const emptyCfg = {
    icon: <MessageCircleQuestion aria-hidden="true" />,
    title: '整理高频问答 FAQ',
    description: '新建或导入 FAQ，发布后可被专家精准召回。',
    action: caps.content ? (
      <Button onClick={() => setCreating(true)}>
        <Plus data-icon="inline-start" aria-hidden="true" /> 新建 FAQ
      </Button>
    ) : undefined,
    footer: caps.content ? undefined : '当前账户没有维护 FAQ 的权限。',
  };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <PageToolbar>
        <div className="flex flex-wrap items-center gap-3">
          <FilterSelect
            label="按 FAQ 状态筛选"
            value={status}
            onValueChange={(next) => {
              const v = parseKnowledgeDocumentStatusFilter(next);
              if (v !== undefined) setStatus(v);
            }}
            options={statusOpts}
            className="w-36"
          />
          <FilterSelect
            label="按推荐筛选"
            value={recommended}
            onValueChange={setRecommended}
            options={recOpts}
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
                ...treeFolders(folders.data).map((i) => ({
                  value: i.id,
                  label: `${'　'.repeat(i.depth)}${i.label}`,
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
              <Upload data-icon="inline-start" aria-hidden="true" />{' '}
              {caps.import ? '导入' : '批次发布'}
            </Button>
          ) : null}
          {caps.export ? (
            <>
              <SelectInput
                aria-label="导出 FAQ 版本"
                triggerClassName="w-28"
                value={exportVersion}
                onValueChange={(n) => (n === 'published' || n === 'draft') && setExportVersion(n)}
                options={verOpts}
              />
              {(['json', 'csv'] as const).map((fmt) => (
                <Button
                  key={fmt}
                  variant="outline"
                  disabled={exporter.isPending}
                  aria-busy={exporter.isPending}
                  onClick={() => download(fmt)}
                >
                  <Download data-icon="inline-start" aria-hidden="true" /> {fmt.toUpperCase()}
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
        <SelectionToolbar
          ariaLabel="FAQ 批量操作"
          count={selectedItems.length}
          onClear={clearSelection}
        >
          {(
            [
              ['启用', 'outline', () => void runBatch('enable', 'FAQ 已批量启用')],
              ['停用', 'outline', () => void runBatch('disable', 'FAQ 已批量停用')],
              ['删除', 'destructive', () => batchDeleteConfirm.ask(selectedItems.length)],
            ] as const
          ).map(([label, variant, onClick]) => (
            <ToolbarButton
              key={label}
              className={buttonVariants({ variant, size: 'sm' })}
              disabled={batch.isPending}
              onClick={onClick}
            >
              {label}
            </ToolbarButton>
          ))}
        </SelectionToolbar>
      ) : null}

      <ListStateBoundary
        isLoading={faqs.isPending}
        error={faqs.error}
        onRetry={() => void faqs.refetch()}
        loadingRows={4}
        isEmpty={faqs.isSuccess && items.length === 0}
        isFiltered={settledQuery !== ''}
        activeFilters={buildFilterChips([
          settledQuery !== '' && {
            key: 'q',
            label: '关键词',
            value: settledQuery,
            onRemove: () => setQuery(''),
          },
        ])}
        empty={emptyCfg}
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
          {items.map((item) => {
            const disabledLock = item.disabledReason !== null && item.disabledReason !== 'manual';
            const qText = item.faq?.question ?? item.title;
            return (
              <li key={item.id} className="flex flex-col gap-1 border-b py-3 last:border-b-0">
                <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
                  {caps.content ? (
                    <Checkbox
                      className="self-center"
                      checked={selectedIds.has(item.id)}
                      onCheckedChange={() => toggleOne(item.id)}
                      aria-label={`选择 ${qText}`}
                    />
                  ) : null}
                  <span className="min-w-0 truncate text-sm font-medium text-fg">{qText}</span>
                  <MappedStatusBadge value={faqStatus(item)} map={faqStatusMap} />
                  {item.faq && item.faq.answers.length > 1 ? (
                    <span className="text-xs text-muted-foreground">
                      {item.faq.answers.length} 个答案
                    </span>
                  ) : null}
                  {item.faq ? (
                    <span className="text-xs text-muted-foreground">
                      {item.faq.answerStrategy === 'random' ? '随机一条' : '全部答案'}
                    </span>
                  ) : null}
                  {item.faq?.isRecommended ? <StatusBadge tone="outline">推荐</StatusBadge> : null}
                  {item.status === 'pending' ? null : (
                    <span className="ml-auto text-xs text-muted-foreground">
                      {documentStatusLabel[item.status]}
                    </span>
                  )}
                </div>
                {item.faq?.answers[0] ? (
                  <p className="line-clamp-2 text-sm text-muted-foreground">
                    {item.faq.answers[0]}
                  </p>
                ) : null}
                <div className="flex flex-wrap items-center gap-2">
                  {caps.content ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={item.faq === null}
                      onClick={() => setEditing(item.id)}
                    >
                      <Pencil data-icon="inline-start" aria-hidden="true" /> 编辑
                    </Button>
                  ) : null}
                  <Button variant="ghost" size="sm" onClick={() => setHistorying(item)}>
                    历史
                  </Button>
                  {caps.publish ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={pending}
                      onClick={() => setPublishing(item)}
                    >
                      发布草稿
                    </Button>
                  ) : null}
                  {caps.content ? (
                    <>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={pending || disabledLock}
                        title={disabledLock ? '来源失效导致的停用需先恢复来源' : undefined}
                        onClick={() =>
                          setStatusMut.mutate(
                            { documentId: item.id, enabled: item.status === 'disabled' },
                            onToast(item.status === 'disabled' ? 'FAQ 已启用' : 'FAQ 已停用'),
                          )
                        }
                      >
                        {item.status === 'disabled' ? '启用' : '停用'}
                      </Button>
                      <Button
                        variant="destructive"
                        size="sm"
                        disabled={pending}
                        onClick={() => deleteConfirm.ask(item)}
                      >
                        <Trash2 data-icon="inline-start" aria-hidden="true" /> 删除
                      </Button>
                    </>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      </ListStateBoundary>

      <CursorListFooter query={faqs} label="FAQ" className="justify-start" />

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
      <ActionConfirm
        state={batchDeleteConfirm}
        title="批量删除 FAQ"
        description={(n) => `将删除选中的 ${n} 条 FAQ 及其版本与索引。此操作不可撤销。`}
      />
      <ActionConfirm
        state={deleteConfirm}
        title="删除 FAQ"
        description={(i) =>
          `将删除「${i.faq?.question ?? i.title}」及其版本与索引。此操作不可撤销。`
        }
      />
    </div>
  );
}
