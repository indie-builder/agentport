import type { KnowledgeBase, MultiBaseSearchHit } from '@agentport/shared';
import { useMutation } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Database, ExternalLink, Search } from 'lucide-react';
import { useState } from 'react';

import type { KnowledgeContentKind } from '../../lib/api.js';
import { rpc } from '../../lib/orpc.js';
import { toastError } from '../../lib/toast.js';
import { InspectorSheet } from '../inspector-sheet.js';
import { PageNote } from '../page.js';
import { SearchInput } from '../search-input.js';
import { EmptyState, LoadingState } from '../states.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import {
  NumberInput,
  NumberInputControl,
  NumberInputDecrement,
  NumberInputGroup,
  NumberInputIncrement,
} from '../ui/number-input.js';
import { SegmentedToggle } from '../view-toggle.js';
import { contentKindLabel, InlineSwitch, locatorLabel } from './knowledge-common.js';

const ALL_KINDS: KnowledgeContentKind[] = ['document', 'faq', 'wiki'];
type SearchScope = 'all' | 'selected';
const SCOPE_OPTIONS: ReadonlyArray<{ value: SearchScope; label: string }> = [
  { value: 'all', label: '全部启用库' },
  { value: 'selected', label: '指定知识库' },
];

export function MultiBaseSearchDrawer({
  open,
  onOpenChange,
  bases,
  finalFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bases: readonly KnowledgeBase[];
  finalFocus?: (() => HTMLElement | null) | undefined;
}) {
  const navigate = useNavigate();
  const activeBases = bases.filter((b) => b.status === 'active');
  const activeIdSet = new Set(activeBases.map((b) => b.id));
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<SearchScope>('all');
  const [selectedBaseIds, setSelectedBaseIds] = useState<string[]>([]);
  const [kinds, setKinds] = useState<KnowledgeContentKind[]>(ALL_KINDS);
  const [topK, setTopK] = useState(10);
  const [rerank, setRerank] = useState(true);

  const validSelectedIds = selectedBaseIds.filter((id) => activeIdSet.has(id));
  const missingTarget = scope === 'selected' && validSelectedIds.length === 0;

  const searchMutation = useMutation({
    mutationFn: (q: string) =>
      rpc.knowledge.bases.searchMultiBase({
        body: {
          query: q,
          ...(scope === 'selected' ? { baseIds: validSelectedIds } : {}),
          topK,
          rerank,
          kinds,
        },
      }),
    onError: toastError,
  });

  const handleScopeChange = (next: SearchScope) => {
    setScope(next);
    if (next === 'selected' && validSelectedIds.length === 0 && activeBases.length > 0) {
      setSelectedBaseIds(activeBases.map((b) => b.id));
    }
  };

  const toggleBase = (id: string) => {
    setSelectedBaseIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const toggleKind = (kind: KnowledgeContentKind) => {
    setKinds((prev) => {
      if (prev.includes(kind)) {
        return prev.length === 1 ? prev : prev.filter((k) => k !== kind);
      }
      return [...prev, kind];
    });
  };

  const submitSearch = () => {
    const trimmed = query.trim();
    if (!trimmed || missingTarget || activeBases.length === 0) return;
    searchMutation.mutate(trimmed);
  };

  const openHit = (hit: MultiBaseSearchHit) => {
    onOpenChange(false);
    if (hit.kind === 'wiki') {
      void navigate({ to: '/knowledge/$baseId', params: { baseId: hit.baseId }, search: { panel: 'wiki' } });
      return;
    }
    if (hit.kind === 'faq') {
      void navigate({ to: '/knowledge/$baseId', params: { baseId: hit.baseId }, search: { panel: 'faqs' } });
      return;
    }
    void navigate({
      to: '/knowledge/$baseId',
      params: { baseId: hit.baseId },
      search: { panel: 'documents', document: hit.documentId },
    });
  };

  const data = searchMutation.data;

  return (
    <InspectorSheet
      open={open}
      onOpenChange={onOpenChange}
      title="跨库联合检索"
      description="同时检索多个启用中的知识库，点击命中结果直达来源文档。"
      size="lg"
      finalFocus={finalFocus}
    >
      <div className="flex min-w-0 flex-col gap-4">
        <form
          className="flex min-w-0 items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            submitSearch();
          }}
        >
          <SearchInput
            label="跨库检索问题"
            placeholder="输入问题或关键词…"
            value={query}
            onChange={setQuery}
            className="min-w-0 flex-1"
          />
          <Button
            type="submit"
            disabled={!query.trim() || missingTarget || activeBases.length === 0 || searchMutation.isPending}
            aria-busy={searchMutation.isPending}
          >
            <Search data-icon="inline-start" aria-hidden="true" />
            {searchMutation.isPending ? '检索中…' : '检索'}
          </Button>
        </form>

        <div className="flex flex-col gap-3 rounded-item border border-line p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-fg">检索范围</span>
              <SegmentedToggle
                label="选择检索范围"
                value={scope}
                options={SCOPE_OPTIONS}
                onChange={handleScopeChange}
              />
            </div>
            <span className="text-xs tabular-nums text-muted-foreground">
              {scope === 'all'
                ? `全部 ${activeBases.length} 个启用库`
                : `已选 ${validSelectedIds.length} / ${activeBases.length} 个`}
            </span>
          </div>

          {activeBases.length === 0 ? (
            <p className="text-xs text-muted-foreground">当前没有启用中的知识库</p>
          ) : scope === 'selected' ? (
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-muted-foreground">
                  {missingTarget ? '请至少勾选 1 个知识库' : '勾选参与本次检索的知识库'}
                </span>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="link"
                    size="xs"
                    disabled={validSelectedIds.length === activeBases.length}
                    onClick={() => setSelectedBaseIds(activeBases.map((b) => b.id))}
                  >
                    全选
                  </Button>
                  <Button
                    type="button"
                    variant="link"
                    size="xs"
                    disabled={validSelectedIds.length === 0}
                    onClick={() => setSelectedBaseIds([])}
                  >
                    清空
                  </Button>
                </div>
              </div>
              <div className="flex max-h-28 flex-wrap gap-x-3 gap-y-1.5 overflow-y-auto rounded-item bg-sunken/70 p-2">
                {activeBases.map((b) => {
                  const checked = validSelectedIds.includes(b.id);
                  return (
                    <label key={b.id} className="flex cursor-pointer items-center gap-1.5 text-xs text-fg">
                      <Checkbox checked={checked} onCheckedChange={() => toggleBase(b.id)} />
                      <span className="max-w-[180px] truncate" title={b.name}>
                        {b.name}
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line pt-2.5">
            <div className="flex items-center gap-2.5">
              {ALL_KINDS.map((k) => (
                <label key={k} className="flex cursor-pointer items-center gap-1.5 text-xs text-fg">
                  <Checkbox checked={kinds.includes(k)} onCheckedChange={() => toggleKind(k)} />
                  {contentKindLabel[k]}
                </label>
              ))}
            </div>
            <InlineSwitch label="重排" checked={rerank} onChange={setRerank} />
            <div className="ml-auto flex items-center gap-1.5">
              <label htmlFor="multi-kb-top-k" className="shrink-0 text-xs text-muted-foreground">
                Top K
              </label>
              <NumberInput
                value={topK}
                min={1}
                max={50}
                step={1}
                className="w-24"
                onValueChange={(n) => setTopK(n && n >= 1 && n <= 50 ? Math.round(n) : 10)}
              >
                <NumberInputGroup>
                  <NumberInputDecrement />
                  <NumberInputControl id="multi-kb-top-k" inputMode="numeric" />
                  <NumberInputIncrement />
                </NumberInputGroup>
              </NumberInput>
            </div>
          </div>
        </div>

        {searchMutation.isPending ? (
          <LoadingState rows={4} />
        ) : !data ? (
          <EmptyState
            variant="idle"
            scale="section"
            icon={<Search aria-hidden="true" />}
            title="输入问题跨库检索"
            description="并行检索所选知识库并融合排序。"
          />
        ) : (
          <div className="flex min-w-0 flex-col gap-3">
            {data.degraded && (
              <PageNote title="部分检索已降级" description="向量检索不可用，当前结果主要基于关键词召回。" />
            )}
            {data.warnings.length > 0 && (
              <ul className="flex flex-col gap-1">
                {data.warnings.map((w) => (
                  <li key={`${w.code}-${w.message}`} className="text-xs text-warning">
                    {w.message}
                  </li>
                ))}
              </ul>
            )}
            {data.hits.length === 0 ? (
              <EmptyState
                variant="filter"
                scale="section"
                title="没有匹配的片段"
                description="尝试调整关键词、勾选更多知识库或放宽内容类型筛选。"
              />
            ) : (
              <>
                <span className="text-xs text-muted-foreground">命中 {data.hits.length} 条结果</span>
                <ul className="flex flex-col divide-y divide-line">
                  {data.hits.map((hit) => {
                    const loc = locatorLabel(hit.locator);
                    return (
                      <li key={`${hit.baseId}:${hit.chunkId}`} className="flex flex-col gap-1.5 py-3 first:pt-0">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <StatusBadge tone="outline">
                            <Database className="mr-1 inline size-3" aria-hidden="true" />
                            {hit.baseName}
                          </StatusBadge>
                          <StatusBadge>{contentKindLabel[hit.kind]}</StatusBadge>
                          <button
                            type="button"
                            onClick={() => openHit(hit)}
                            className="inline-flex min-w-0 items-center gap-1 truncate text-sm font-medium text-fg hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            title={hit.documentTitle}
                          >
                            <span className="truncate">{hit.documentTitle}</span>
                            <ExternalLink className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                          </button>
                          <span className="ml-auto shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                            {loc ? `${loc} · ` : ''}
                            {hit.score.toFixed(4)}
                          </span>
                        </div>
                        <p className="line-clamp-3 text-sm text-muted-foreground">{hit.content}</p>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
          </div>
        )}
      </div>
    </InspectorSheet>
  );
}
