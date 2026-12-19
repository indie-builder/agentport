import {
  ChevronDown,
  ChevronRight,
  Download,
  EllipsisVertical,
  FlaskConical,
  MessageCircleQuestion,
  Pencil,
  Plus,
  Search,
  Upload,
} from 'lucide-react';
import { useMemo, useState } from 'react';

import { errorMessage, type KnowledgeFaqBatchResult, type KnowledgeFaqSummary } from '../../lib/api.js';
import { downloadBlob } from '../../lib/browser-files.js';
import { useTriggerFocus } from '../../lib/dialog-guard.js';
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
import { CursorListFooter } from '../cursor-list-footer.js';
import { FilterSelect } from '../filter-select.js';
import { InspectorSheet } from '../inspector-sheet.js';
import { PageToolbar } from '../page.js';
import { SearchInput } from '../search-input.js';
import { EmptyState, ErrorState, LoadingState, mkChip } from '../states.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu.js';
import { Switch } from '../ui/switch.js';
import {
  BatchBar,
  InlineSwitch,
  keyedEntries,
  NumericStepField,
  parseKnowledgeDocumentStatusFilter,
  toastMut,
  treeFolders,
  useSelection,
} from './knowledge-common.js';
import { FaqDialog, FaqHistoryDialog, FaqPublishDialog } from './knowledge-faq-dialogs.js';
import { FaqImportDialog } from './knowledge-faq-import.js';
import { FaqRetrievalControls, KnowledgeSearchResults } from './knowledge-search.js';

const FAQ_BATCH_LIMIT = 100;
const STATUS_OPTS = [
  { value: 'all', label: '全部状态' },
  { value: 'ready', label: '可召回' },
  { value: 'pending', label: '未发布草稿' },
  { value: 'disabled', label: '已停用' },
] as const;
const REC_OPTS = [
  { value: 'all', label: '全部推荐' },
  { value: 'true', label: '推荐' },
  { value: 'false', label: '非推荐' },
] as const;

const EXPORT_ITEMS: ReadonlyArray<{ label: string; version: 'published' | 'draft'; format: 'json' | 'csv' }> = [
  { label: '导出已发布 JSON', version: 'published', format: 'json' },
  { label: '导出已发布 CSV', version: 'published', format: 'csv' },
  { label: '导出草稿 JSON', version: 'draft', format: 'json' },
  { label: '导出草稿 CSV', version: 'draft', format: 'csv' },
];

const faqStatus = (i: KnowledgeFaqSummary) =>
  i.status === 'failed' || i.status === 'processing' || i.status === 'disabled'
    ? i.status
    : i.status === 'pending' || !i.currentVersionId
      ? ('draft' as const)
      : ('published' as const);
const faqStatusMeta = {
  published: { label: '已发布', tone: 'success' as const },
  draft: { label: '草稿', tone: 'warn' as const },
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
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [testOpen, setTestOpen] = useState(false);
  const testFocus = useTriggerFocus();
  const folders = useKnowledgeFolders(baseId);
  const faqs = useKnowledgeFaqs(baseId, {
    ...(settled ? { q: settled } : {}),
    ...(status !== 'all' ? { status } : {}),
    ...(folder !== 'all' ? { folderId: folder } : {}),
    ...(recommended !== 'all' ? { isRecommended: recommended === 'true' } : {}),
  });
  useDrainPages(faqs);
  const items = useMemo(() => faqs.data?.pages.flatMap((p) => p.items) ?? [], [faqs.data]);
  const sel = useSelection(items);
  const publish = usePublishKnowledgeFaq(baseId);
  const setStatusMut = useSetKnowledgeFaqStatus(baseId);
  const remove = useDeleteKnowledgeFaq(baseId);
  const exporter = useExportKnowledgeFaqs();
  const batch = useBatchKnowledgeFaqs(baseId);
  const [modal, setModal] = useState<FaqModal | null>(null);
  const pending = publish.isPending || setStatusMut.isPending || exporter.isPending || batch.isPending;

  const toggleExpand = (id: string) =>
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const runBatch = async (action: 'enable' | 'disable' | 'delete', ok: string) => {
    if (!sel.selected.length) return;
    const targets = sel.selected.map((it) => ({ documentId: it.id }));
    const res: KnowledgeFaqBatchResult['results'] = [];
    for (let i = 0; i < targets.length; i += FAQ_BATCH_LIMIT) {
      try {
        res.push(...(await batch.mutateAsync({ action, items: targets.slice(i, i + FAQ_BATCH_LIMIT) })).results);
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
    } else toastError(`${failed.length} 条失败：${failed[0]?.message ?? failed[0]?.code ?? '未知原因'}`);
  };
  const closeModal = () => setModal(null);

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <PageToolbar>
        <div className="flex flex-wrap items-center gap-2">
          <FilterSelect
            label="按 FAQ 状态筛选"
            value={status}
            onValueChange={(n) => {
              const v = parseKnowledgeDocumentStatusFilter(n);
              if (v) setStatus(v);
            }}
            options={STATUS_OPTS}
            className="w-32"
          />
          <FilterSelect
            label="按推荐筛选"
            value={recommended}
            onValueChange={setRecommended}
            options={REC_OPTS}
            className="w-28"
          />
          {(folders.data?.length ?? 0) > 0 && (
            <FilterSelect
              label="按 FAQ 目录筛选"
              value={folder}
              onValueChange={setFolder}
              className="w-32"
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
            className="min-w-40 flex-1 sm:w-52 sm:flex-none"
          />
          {caps.execute && (
            <Button
              variant="outline"
              onClick={(e) => {
                testFocus.capture(e.currentTarget);
                setTestOpen(true);
              }}
            >
              <FlaskConical data-icon="inline-start" aria-hidden="true" />
              命中测试
            </Button>
          )}
          {(caps.import || caps.publish) && (
            <Button variant="outline" onClick={() => setModal({ kind: 'import' })}>
              <Upload data-icon="inline-start" aria-hidden="true" /> {caps.import ? '导入' : '批次发布'}
            </Button>
          )}
          {caps.export && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button variant="outline" disabled={exporter.isPending} aria-busy={exporter.isPending}>
                    <Download data-icon="inline-start" aria-hidden="true" />
                    {exporter.isPending ? '导出中…' : '导出'}
                    <ChevronDown data-icon="inline-end" aria-hidden="true" />
                  </Button>
                }
              />
              <DropdownMenuContent align="end" sideOffset={4} className="w-44">
                {EXPORT_ITEMS.map((ex, idx) => (
                  <div key={`${ex.version}-${ex.format}`}>
                    {idx === 2 && <DropdownMenuSeparator />}
                    <DropdownMenuItem
                      onSelect={() =>
                        exporter.mutate(
                          { baseId, format: ex.format, version: ex.version },
                          {
                            onSuccess: (b) => downloadBlob(b, `faqs-${ex.version}.${ex.format}`),
                            onError: toastError,
                          },
                        )
                      }
                    >
                      {ex.label}
                    </DropdownMenuItem>
                  </div>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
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
            { label: '启用', disabled: batch.isPending, onClick: () => void runBatch('enable', 'FAQ 已批量启用') },
            { label: '停用', disabled: batch.isPending, onClick: () => void runBatch('disable', 'FAQ 已批量停用') },
            {
              label: '删除',
              variant: 'destructive',
              disabled: batch.isPending,
              onClick: () => setModal({ kind: 'batchDelete' }),
            },
          ]}
        />
      )}

      {faqs.isPending ? (
        <LoadingState rows={4} />
      ) : faqs.isError ? (
        <ErrorState error={faqs.error} onRetry={() => void faqs.refetch()} />
      ) : !items.length ? (
        settled === '' ? (
          <EmptyState
            variant="stage"
            scale="section"
            icon={<MessageCircleQuestion aria-hidden="true" />}
            title="整理高频问答 FAQ"
            description="新建或导入 FAQ，发布后可被专家精准召回。"
            {...(caps.content
              ? {
                  action: (
                    <Button onClick={() => setModal({ kind: 'create' })}>
                      <Plus data-icon="inline-start" aria-hidden="true" /> 新建 FAQ
                    </Button>
                  ),
                }
              : { footer: '当前账户没有维护 FAQ 的权限。' })}
          />
        ) : (
          <EmptyState
            variant="filter"
            scale="section"
            title="没有匹配的 FAQ"
            activeFilters={mkChip('q', '关键词', settled, () => setQuery(''))}
            action={
              <Button variant="outline" size="sm" onClick={() => setQuery('')}>
                清除搜索
              </Button>
            }
          />
        )
      ) : (
        <ul className="divide-y divide-line rounded-card border border-line bg-surface">
          {items.map((it) => {
            const st = faqStatusMeta[faqStatus(it)];
            const title = it.faq?.question ?? it.title;
            const locked = it.disabledReason !== null && it.disabledReason !== 'manual';
            const disabled = it.status === 'disabled';
            const expanded = expandedIds.has(it.id);
            const simCount = it.faq?.similarQuestions.length ?? 0;
            const negCount = it.faq?.negativeQuestions.length ?? 0;
            const ansCount = it.faq?.answers.length ?? 0;

            return (
              <li
                key={it.id}
                className="flex flex-col gap-2 px-4 py-3 transition-colors duration-150 ease-out-soft hover:bg-hover/30"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  {caps.content && (
                    <Checkbox
                      checked={sel.ids.has(it.id)}
                      onCheckedChange={() => sel.toggle(it.id)}
                      aria-label={`选择 ${title}`}
                    />
                  )}
                  <button
                    type="button"
                    aria-expanded={expanded}
                    aria-label={expanded ? `收起 ${title} 详情` : `展开 ${title} 详情`}
                    onClick={() => toggleExpand(it.id)}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {expanded ? (
                      <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    ) : (
                      <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    )}
                    <span className="min-w-0 truncate text-sm font-medium text-fg" title={title}>
                      {title}
                    </span>
                    <StatusBadge tone={st.tone} className="shrink-0">
                      {st.label}
                    </StatusBadge>
                    {it.faq?.isRecommended && (
                      <StatusBadge tone="outline" className="shrink-0">
                        推荐
                      </StatusBadge>
                    )}
                    {simCount > 0 && (
                      <span className="shrink-0 rounded-tag bg-chip px-1.5 py-0.5 text-2xs tabular-nums text-muted-foreground">
                        相似问 ({simCount})
                      </span>
                    )}
                    {negCount > 0 && (
                      <span className="shrink-0 rounded-tag bg-sunken px-1.5 py-0.5 text-2xs tabular-nums text-muted-foreground">
                        反例 ({negCount})
                      </span>
                    )}
                    {ansCount > 1 && (
                      <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                        {ansCount} 条答案{it.faq?.answerStrategy === 'random' ? ' · 随机' : ''}
                      </span>
                    )}
                  </button>

                  <div className="ml-auto flex shrink-0 items-center gap-2">
                    {caps.content && (
                      <Switch
                        size="sm"
                        checked={!disabled}
                        disabled={pending || locked}
                        aria-label={disabled ? `启用 ${title}` : `停用 ${title}`}
                        title={locked ? '来源失效导致的停用需先恢复来源' : disabled ? '点击启用' : '点击停用'}
                        onCheckedChange={(checked) =>
                          setStatusMut.mutate(
                            { documentId: it.id, enabled: checked },
                            toastMut(checked ? 'FAQ 已启用' : 'FAQ 已停用'),
                          )
                        }
                      />
                    )}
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
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        render={
                          <Button variant="ghost" size="icon-sm" aria-label={`更多操作：${title}`}>
                            <EllipsisVertical aria-hidden="true" />
                          </Button>
                        }
                      />
                      <DropdownMenuContent align="end" sideOffset={4} className="w-40">
                        <DropdownMenuItem onSelect={() => setModal({ kind: 'history', item: it })}>
                          版本历史
                        </DropdownMenuItem>
                        {caps.publish && (
                          <DropdownMenuItem disabled={pending} onSelect={() => setModal({ kind: 'publish', item: it })}>
                            发布草稿
                          </DropdownMenuItem>
                        )}
                        {caps.content && (
                          <>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              variant="destructive"
                              disabled={pending}
                              onSelect={() => setModal({ kind: 'delete', item: it })}
                            >
                              删除
                            </DropdownMenuItem>
                          </>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                </div>

                {!expanded && it.faq?.answers[0] && (
                  <p className="line-clamp-2 pl-6 text-xs leading-relaxed text-muted-foreground">{it.faq.answers[0]}</p>
                )}

                {expanded && it.faq && (
                  <div className="ml-6 flex flex-col gap-2.5 rounded-item border border-line bg-sunken/50 p-3 text-xs">
                    <div className="flex flex-col gap-1">
                      <span className="font-medium text-muted-foreground">
                        答案（{it.faq.answerStrategy === 'random' ? '随机返回一条' : '返回全部'} ·{' '}
                        {it.faq.answers.length} 条）
                      </span>
                      {it.faq.answers.length === 1 ? (
                        <p className="whitespace-pre-wrap text-sm leading-relaxed text-fg">{it.faq.answers[0]}</p>
                      ) : (
                        <ol className="flex list-decimal flex-col gap-1.5 pl-4 text-sm leading-relaxed text-fg">
                          {keyedEntries(it.faq.answers, 'ans').map((e) => (
                            <li key={e.key} className="whitespace-pre-wrap">
                              {e.line}
                            </li>
                          ))}
                        </ol>
                      )}
                    </div>
                    {it.faq.similarQuestions.length > 0 && (
                      <div className="flex flex-col gap-1">
                        <span className="font-medium text-muted-foreground">
                          相似问 ({it.faq.similarQuestions.length})
                        </span>
                        <div className="flex flex-wrap gap-1.5">
                          {it.faq.similarQuestions.map((q) => (
                            <span key={q} className="rounded-tag bg-chip px-2 py-0.5 text-xs text-fg">
                              {q}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                    {it.faq.negativeQuestions.length > 0 && (
                      <div className="flex flex-col gap-1">
                        <span className="font-medium text-muted-foreground">
                          反例问题 ({it.faq.negativeQuestions.length})
                        </span>
                        <div className="flex flex-wrap gap-1.5">
                          {it.faq.negativeQuestions.map((q) => (
                            <span
                              key={q}
                              className="rounded-tag border border-line bg-surface px-2 py-0.5 text-xs text-muted-foreground"
                            >
                              {q}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                    {it.tags.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-2xs text-muted-foreground">
                        <span>标签：</span>
                        {it.tags.map((t) => (
                          <StatusBadge key={t} tone="outline">
                            {t}
                          </StatusBadge>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <CursorListFooter query={faqs} label=" FAQ" className="justify-start" />

      {caps.execute && (
        <InspectorSheet
          open={testOpen}
          onOpenChange={setTestOpen}
          title="FAQ 命中测试"
          description="输入用户自然问法，实时验证标准问、相似问、反例排除与直接答案门槛效果。"
          size="lg"
          finalFocus={testFocus.finalFocus}
        >
          <FaqTestDrawerBody baseId={baseId} />
        </InspectorSheet>
      )}

      {(modal?.kind === 'create' || modal?.kind === 'edit') && (
        <FaqDialog
          baseId={baseId}
          {...(modal.kind === 'edit' ? { documentId: modal.id } : {})}
          folders={folders.data ?? []}
          canPublish={caps.publish}
          onClose={closeModal}
        />
      )}
      {modal?.kind === 'publish' && (
        <FaqPublishDialog baseId={baseId} documentId={modal.item.id} canExecute={caps.execute} onClose={closeModal} />
      )}
      {modal?.kind === 'history' && (
        <FaqHistoryDialog baseId={baseId} canPublish={caps.publish} item={modal.item} onClose={closeModal} />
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

function FaqTestDrawerBody({ baseId }: { baseId: string }) {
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
    <div className="flex min-w-0 flex-col gap-4">
      <form
        className="flex flex-col gap-3 rounded-card border border-line bg-sunken/40 p-3.5"
        onSubmit={(e) => {
          e.preventDefault();
          const n = draft.trim();
          if (n === term) {
            if (n) void result.refetch();
          } else setTerm(n);
        }}
      >
        <div className="flex items-center gap-2">
          <SearchInput
            label="FAQ 命中测试"
            placeholder="输入用户问法…"
            value={draft}
            onChange={setDraft}
            className="min-w-0 flex-1"
          />
          <Button type="submit" disabled={!draft.trim()}>
            <Search data-icon="inline-start" aria-hidden="true" /> 测试
          </Button>
        </div>
        <div className="grid gap-3 border-t border-line pt-3 sm:grid-cols-2">
          <div className="flex flex-col gap-2.5">
            <InlineSwitch label="启用重排" ariaLabel="启用重排" checked={rerank} onChange={setRerank} />
            <NumericStepField
              id="faq-test-threshold"
              label="向量门槛"
              value={minVectorScore}
              min={-1}
              max={1}
              step={0.05}
              onChange={(n) => setMinVectorScore(n ?? 0.3)}
            />
          </div>
          <FaqRetrievalControls idPrefix="faq-test" value={opts} onChange={(p) => setOpts((c) => ({ ...c, ...p }))} />
        </div>
      </form>

      {term === '' ? (
        <EmptyState
          variant="idle"
          scale="panel"
          icon={<FlaskConical aria-hidden="true" />}
          title="输入问法开始测试"
          description="将展示命中的 FAQ、匹配问法类型、得分明细及是否触发直接答案。"
        />
      ) : result.isPending ? (
        <LoadingState rows={3} />
      ) : result.isError ? (
        <ErrorState error={result.error} onRetry={() => void result.refetch()} />
      ) : (
        result.data && <KnowledgeSearchResults result={result.data} emptyTitle="没有命中 FAQ" highlightQuery={term} />
      )}
    </div>
  );
}
