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
import {
  errorMessage,
  type KnowledgeFaqBatchResult,
  type KnowledgeFaqSummary,
} from '../../lib/api.js';
import { downloadBlob } from '../../lib/browser-files.js';
import {
  useBatchKnowledgeFaqs,
  useDeleteKnowledgeFaq,
  useDrainPages,
  useExportKnowledgeFaqs,
  useKnowledgeFaqs,
  useKnowledgeFaqTest,
  useKnowledgeFolders,
  usePublishKnowledgeFaq,
  useSetKnowledgeFaqStatus,
} from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useDebouncedValue } from '../../lib/use-debounced-value.js';
import { ConfirmDialog } from '../confirm-dialog.js';
import { FilterSelect } from '../filter-select.js';
import { PageSection, PageToolbar } from '../page.js';
import { SearchInput } from '../search-input.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { FaqDialog, FaqHistoryDialog, FaqPublishDialog } from './knowledge-faq-dialogs.js';
import { FaqImportDialog } from './knowledge-faq-import.js';
import { FaqRetrievalControls, KnowledgeSearchResults } from './knowledge-search.js';
import {
  BatchBar,
  documentStatusLabel,
  InlineSwitch,
  NumericStepField,
  parseKnowledgeDocumentStatusFilter,
  QueryView,
  SimpleSelect,
  toastMut,
  treeFolders,
  useSelection,
} from './knowledge-shared.js';

const FAQ_BATCH_LIMIT = 100;
const faqStatus = (i: KnowledgeFaqSummary) =>
  i.status === 'failed' || i.status === 'processing' || i.status === 'disabled'
    ? i.status
    : i.status === 'pending' || !i.currentVersionId
      ? ('draft' as const)
      : ('published' as const);
const faqStatusMeta = {
  published: { label: '已发布', tone: 'success' as const },
  draft: { label: '未发布草稿', tone: 'warn' as const },
  disabled: { label: '已停用', tone: 'outline' as const },
  processing: { label: '解析中', tone: 'warn' as const },
  failed: { label: '失败', tone: 'danger' as const },
};

type FaqModal =
  | { kind: 'create' | 'import' | 'batchDelete' }
  | { kind: 'edit'; id: string }
  | { kind: 'delete' | 'publish' | 'history'; item: KnowledgeFaqSummary };

export function FaqTab({
  baseId,
  caps,
}: {
  baseId: string;
  caps: { content: boolean; publish: boolean; execute: boolean; import: boolean; export: boolean };
}) {
  const [query, setQuery] = useState('');
  const settled = useDebouncedValue(query.trim(), 300);
  const [status, setStatus] = useState<'all' | KnowledgeFaqSummary['status']>('all');
  const [folder, setFolder] = useState('all');
  const [recommended, setRecommended] = useState('all');
  const folders = useKnowledgeFolders(baseId);
  const faqs = useKnowledgeFaqs(baseId, {
    ...(settled ? { q: settled } : {}),
    ...(status !== 'all' ? { status } : {}),
    ...(folder !== 'all' ? { folderId: folder } : {}),
    ...(recommended !== 'all' ? { isRecommended: recommended === 'true' } : {}),
  });
  useDrainPages(faqs);
  const items = faqs.data?.pages.flatMap((p) => p.items) ?? [];
  const sel = useSelection(items);
  const publish = usePublishKnowledgeFaq(baseId);
  const setStatusMut = useSetKnowledgeFaqStatus(baseId);
  const remove = useDeleteKnowledgeFaq(baseId);
  const exporter = useExportKnowledgeFaqs();
  const batch = useBatchKnowledgeFaqs(baseId);
  const [modal, setModal] = useState<FaqModal | null>(null);
  const [exportVersion, setExportVersion] = useState<'published' | 'draft'>('published');
  const pending =
    publish.isPending || setStatusMut.isPending || exporter.isPending || batch.isPending;

  const runBatch = async (action: 'enable' | 'disable' | 'delete', ok: string) => {
    if (!sel.selected.length) return;
    const targets = sel.selected.map((it) => ({ documentId: it.id }));
    const res: KnowledgeFaqBatchResult['results'] = [];
    for (let i = 0; i < targets.length; i += FAQ_BATCH_LIMIT) {
      try {
        res.push(
          ...(await batch.mutateAsync({ action, items: targets.slice(i, i + FAQ_BATCH_LIMIT) }))
            .results,
        );
      } catch (err) {
        const failed = res.filter((r) => r.status === 'failed').length;
        toastError(
          res.length
            ? `批量操作中断：已返回 ${res.length} 条${failed ? `（失败 ${failed} 条）` : ''}，${errorMessage(err)}`
            : err,
        );
        return;
      }
    }
    const failed = res.filter((r) => r.status === 'failed');
    if (!failed.length) {
      sel.clear();
      toastSuccess(ok);
    } else
      toastError(`${failed.length} 条失败：${failed[0]?.message ?? failed[0]?.code ?? '未知原因'}`);
  };
  const closeModal = () => setModal(null);

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <PageToolbar>
        <div className="flex flex-wrap items-center gap-3">
          <FilterSelect
            label="按 FAQ 状态筛选"
            value={status}
            onValueChange={(n) => {
              const v = parseKnowledgeDocumentStatusFilter(n);
              if (v) setStatus(v);
            }}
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
          {(folders.data?.length ?? 0) > 0 && (
            <SimpleSelect
              ariaLabel="按 FAQ 目录筛选"
              value={folder}
              onValueChange={setFolder}
              className="w-36"
              options={[
                { value: 'all', label: '全部目录' },
                ...treeFolders(folders.data ?? []).map((f) => ({
                  value: f.id,
                  label: `${'　'.repeat(f.depth)}${f.label}`,
                })),
              ]}
            />
          )}
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <SearchInput
            label="搜索 FAQ"
            placeholder="搜索标准问…"
            value={query}
            onChange={setQuery}
            className="min-w-40 flex-1 sm:w-56 sm:flex-none"
          />
          {(caps.import || caps.publish) && (
            <Button variant="outline" onClick={() => setModal({ kind: 'import' })}>
              <Upload data-icon="inline-start" aria-hidden="true" />{' '}
              {caps.import ? '导入' : '批次发布'}
            </Button>
          )}
          {caps.export && (
            <>
              <SimpleSelect
                ariaLabel="导出 FAQ 版本"
                value={exportVersion}
                onValueChange={(v) => (v === 'published' || v === 'draft') && setExportVersion(v)}
                className="w-28"
                options={[
                  { value: 'published', label: '已发布' },
                  { value: 'draft', label: '草稿' },
                ]}
              />
              {(['json', 'csv'] as const).map((fmt) => (
                <Button
                  key={fmt}
                  variant="outline"
                  disabled={exporter.isPending}
                  aria-busy={exporter.isPending}
                  onClick={() =>
                    exporter.mutate(
                      { baseId, format: fmt, version: exportVersion },
                      {
                        onSuccess: (b) => downloadBlob(b, `faqs-${exportVersion}.${fmt}`),
                        onError: toastError,
                      },
                    )
                  }
                >
                  <Download data-icon="inline-start" aria-hidden="true" /> {fmt.toUpperCase()}
                </Button>
              ))}
            </>
          )}
          {caps.content && (
            <Button onClick={() => setModal({ kind: 'create' })}>
              <Plus data-icon="inline-start" aria-hidden="true" /> 新建 FAQ
            </Button>
          )}
        </div>
      </PageToolbar>

      {caps.content && sel.selected.length > 0 && (
        <BatchBar
          label="FAQ 批量操作"
          count={sel.selected.length}
          onClear={sel.clear}
          actions={[
            {
              label: '启用',
              disabled: batch.isPending,
              onClick: () => void runBatch('enable', 'FAQ 已批量启用'),
            },
            {
              label: '停用',
              disabled: batch.isPending,
              onClick: () => void runBatch('disable', 'FAQ 已批量停用'),
            },
            {
              label: '删除',
              variant: 'destructive',
              disabled: batch.isPending,
              onClick: () => setModal({ kind: 'batchDelete' }),
            },
          ]}
        />
      )}

      <QueryView
        pending={faqs.isPending}
        error={faqs.isError ? faqs.error : null}
        onRetry={() => void faqs.refetch()}
        rows={4}
        empty={faqs.isSuccess && items.length === 0}
        emptyProps={
          settled === ''
            ? {
                variant: 'stage',
                scale: 'section',
                icon: <MessageCircleQuestion aria-hidden="true" />,
                title: '整理高频问答 FAQ',
                description: '新建或导入 FAQ，发布后可被专家精准召回。',
                action: caps.content ? (
                  <Button onClick={() => setModal({ kind: 'create' })}>
                    <Plus data-icon="inline-start" aria-hidden="true" /> 新建 FAQ
                  </Button>
                ) : undefined,
                footer: caps.content ? undefined : '当前账户没有维护 FAQ 的权限。',
              }
            : {
                variant: 'filter',
                scale: 'section',
                title: '没有匹配的 FAQ',
                activeFilters: [
                  { key: 'q', label: '关键词', value: settled, onRemove: () => setQuery('') },
                ],
                action: (
                  <Button variant="outline" size="sm" onClick={() => setQuery('')}>
                    清除搜索
                  </Button>
                ),
              }
        }
      >
        <ul className="flex flex-col">
          {items.map((it) => {
            const st = faqStatusMeta[faqStatus(it)];
            const locked = it.disabledReason !== null && it.disabledReason !== 'manual';
            return (
              <li key={it.id} className="flex flex-col gap-1 border-b py-3 last:border-b-0">
                <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
                  {caps.content && (
                    <Checkbox
                      className="self-center"
                      checked={sel.ids.has(it.id)}
                      onCheckedChange={() => sel.toggle(it.id)}
                      aria-label={`选择 ${it.faq?.question ?? it.title}`}
                    />
                  )}
                  <span className="min-w-0 truncate text-sm font-medium text-fg">
                    {it.faq?.question ?? it.title}
                  </span>
                  <StatusBadge tone={st.tone}>{st.label}</StatusBadge>
                  {it.faq && it.faq.answers.length > 1 && (
                    <span className="text-xs text-muted-foreground">
                      {it.faq.answers.length} 个答案
                    </span>
                  )}
                  {it.faq && (
                    <span className="text-xs text-muted-foreground">
                      {it.faq.answerStrategy === 'random' ? '随机一条' : '全部答案'}
                    </span>
                  )}
                  {it.faq?.isRecommended && <StatusBadge tone="outline">推荐</StatusBadge>}
                  {it.status !== 'pending' && (
                    <span className="ml-auto text-xs text-muted-foreground">
                      {documentStatusLabel[it.status]}
                    </span>
                  )}
                </div>
                {it.faq?.answers[0] && (
                  <p className="line-clamp-2 text-sm text-muted-foreground">{it.faq.answers[0]}</p>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  {caps.content && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={it.faq === null}
                      onClick={() => setModal({ kind: 'edit', id: it.id })}
                    >
                      <Pencil data-icon="inline-start" aria-hidden="true" /> 编辑
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setModal({ kind: 'history', item: it })}
                  >
                    历史
                  </Button>
                  {caps.publish && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={pending}
                      onClick={() => setModal({ kind: 'publish', item: it })}
                    >
                      发布草稿
                    </Button>
                  )}
                  {caps.content && (
                    <>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={pending || locked}
                        title={locked ? '来源失效导致的停用需先恢复来源' : undefined}
                        onClick={() =>
                          setStatusMut.mutate(
                            { documentId: it.id, enabled: it.status === 'disabled' },
                            toastMut(it.status === 'disabled' ? 'FAQ 已启用' : 'FAQ 已停用'),
                          )
                        }
                      >
                        {it.status === 'disabled' ? '启用' : '停用'}
                      </Button>
                      <Button
                        variant="destructive"
                        size="sm"
                        disabled={pending}
                        onClick={() => setModal({ kind: 'delete', item: it })}
                      >
                        <Trash2 data-icon="inline-start" aria-hidden="true" /> 删除
                      </Button>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      </QueryView>
      {faqs.hasNextPage && (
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
      )}
      {caps.execute && <FaqTest baseId={baseId} />}
      {(modal?.kind === 'create' || modal?.kind === 'edit') && (
        <FaqDialog
          baseId={baseId}
          {...(modal.kind === 'edit' ? { documentId: modal.id } : {})}
          folders={folders.data ?? []}
          onClose={closeModal}
        />
      )}
      {modal?.kind === 'publish' && (
        <FaqPublishDialog
          baseId={baseId}
          documentId={modal.item.id}
          canExecute={caps.execute}
          onClose={closeModal}
        />
      )}
      {modal?.kind === 'history' && (
        <FaqHistoryDialog
          baseId={baseId}
          canPublish={caps.publish}
          item={modal.item}
          onClose={closeModal}
        />
      )}
      {modal?.kind === 'import' && (
        <FaqImportDialog
          baseId={baseId}
          canImport={caps.import}
          canPublish={caps.publish}
          canExecute={caps.execute}
          onClose={closeModal}
        />
      )}
      {modal?.kind === 'batchDelete' && (
        <ConfirmDialog
          open
          title="批量删除 FAQ"
          description={`将删除选中的 ${sel.selected.length} 条 FAQ 及其版本与索引。此操作不可撤销。`}
          confirmLabel="删除"
          confirmDisabled={batch.isPending}
          onClose={closeModal}
          onConfirm={() => runBatch('delete', 'FAQ 已批量删除')}
        />
      )}
      {modal?.kind === 'delete' && (
        <ConfirmDialog
          open
          title="删除 FAQ"
          description={`将删除「${modal.item.faq?.question ?? modal.item.title}」及其版本与索引。此操作不可撤销。`}
          confirmLabel="删除"
          onClose={closeModal}
          onConfirm={async () => {
            await remove.mutateAsync(modal.item.id);
            toastSuccess('FAQ 已删除');
          }}
        />
      )}
    </div>
  );
}

function FaqTest({ baseId }: { baseId: string }) {
  const [draft, setDraft] = useState('');
  const [term, setTerm] = useState('');
  const [rerank, setRerank] = useState(true);
  const [minVectorScore, setMinVectorScore] = useState(0.3);
  const [opts, setOpts] = useState<{
    onlyRecommended?: boolean | undefined;
    faqPriority?: boolean | undefined;
    faqDirectAnswerThreshold?: number | undefined;
  }>({});
  const result = useKnowledgeFaqTest(baseId, { q: term, rerank, minVectorScore, ...opts });
  return (
    <PageSection title="命中测试" divided>
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          const n = draft.trim();
          if (n === term) {
            if (n) void result.refetch();
          } else setTerm(n);
        }}
      >
        <SearchInput
          label="FAQ 命中测试"
          placeholder="输入用户问法…"
          value={draft}
          onChange={setDraft}
          className="min-w-48 flex-1 sm:max-w-md"
        />
        <InlineSwitch label="重排" ariaLabel="启用重排" checked={rerank} onChange={setRerank} />
        <NumericStepField
          id="faq-test-threshold"
          label="向量门槛"
          value={minVectorScore}
          min={-1}
          max={1}
          step={0.05}
          className="w-32"
          onChange={(n) => setMinVectorScore(n ?? 0.3)}
        />
        <FaqRetrievalControls
          idPrefix="faq-test"
          value={opts}
          onChange={(p) => setOpts((c) => ({ ...c, ...p }))}
        />
        <Button type="submit" disabled={!draft.trim()}>
          <Search data-icon="inline-start" aria-hidden="true" /> 测试
        </Button>
      </form>
      <QueryView
        pending={term !== '' && result.isPending}
        error={term !== '' && result.isError ? result.error : null}
        onRetry={() => void result.refetch()}
        rows={2}
      >
        {result.data && <KnowledgeSearchResults result={result.data} emptyTitle="没有命中 FAQ" />}
      </QueryView>
    </PageSection>
  );
}
