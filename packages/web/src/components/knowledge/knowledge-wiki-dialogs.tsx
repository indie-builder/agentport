import { slugSchema } from '@agentport/shared';
import { useQueryClient } from '@tanstack/react-query';
import { createRovingFocus, definePrimitive, selects, spatialMove } from '@ui-sdk/core';
import { createParts } from '@ui-sdk/react/primitive';
import { ChevronDown, GitCompare, History, Link2, Network, Sparkles } from 'lucide-react';
import { useMemo, useState } from 'react';
import { z } from 'zod';

import type { KnowledgeWikiGraph as WikiGraph, KnowledgeWikiPageDetail, KnowledgeWikiVersion } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { guardedOpenChange, useDialogClose } from '../../lib/dialog-guard.js';
import { formatDateTime } from '../../lib/format.js';
import {
  knowledgeKeys,
  useCreateKnowledgeWikiPage,
  useKnowledgeWikiDiff,
  useKnowledgeWikiLinks,
  usePublishKnowledgeWikiVersion,
  useRollbackKnowledgeWikiPage,
} from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { ConfirmDialog } from '../confirm-dialog.js';
import { DialogShell } from '../dialog-shell.js';
import { FormDialog, FormField, SelectField } from '../form-dialog.js';
import { LazyMarkdown as Markdown } from '../lazy-markdown.js';
import { PageSection } from '../page.js';
import { SearchInput } from '../search-input.js';
import { EmptyState, ErrorState, LoadingState, mkChip } from '../states.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { Dialog } from '../ui/dialog.js';
import { Field, FieldLabel } from '../ui/field.js';
import * as Pop from '../ui/popover.js';
import { Textarea } from '../ui/textarea.js';
import { Disclosure, LineDiffColumns } from './knowledge-common.js';

export type WikiPageSummary = Omit<KnowledgeWikiPageDetail, 'versions' | 'nextCursor'>;

export function wikiTreePages(pages: WikiPageSummary[]) {
  const byParent = new Map<string | null, WikiPageSummary[]>();
  for (const p of pages) {
    const pid = p.parentId ?? null;
    const list = byParent.get(pid);
    if (list) list.push(p);
    else byParent.set(pid, [p]);
  }
  for (const list of byParent.values())
    list.sort((a, b) => (a.position ?? 0) - (b.position ?? 0) || a.title.localeCompare(b.title));
  const rows: Array<{ page: WikiPageSummary; depth: number }> = [];
  const seen = new Set<string>();
  const walk = (pid: string | null, depth: number) => {
    for (const p of byParent.get(pid) ?? []) {
      if (seen.has(p.id)) continue;
      seen.add(p.id);
      rows.push({ page: p, depth });
      walk(p.id, depth + 1);
    }
  };
  walk(null, 0);
  for (const p of pages) if (!seen.has(p.id)) rows.push({ page: p, depth: 0 });
  return rows;
}

export function isWikiDescendant(pages: readonly WikiPageSummary[], ancestorId: string, candidateId: string): boolean {
  const parentOf = new Map(pages.map((p) => [p.id, p.parentId ?? null]));
  let cur: string | null = candidateId;
  const seen = new Set<string>();
  while (cur) {
    if (cur === ancestorId) return true;
    if (seen.has(cur)) break;
    seen.add(cur);
    cur = parentOf.get(cur) ?? null;
  }
  return false;
}

export function filterWikiTreeRows(rows: ReadonlyArray<{ page: WikiPageSummary; depth: number }>, query: string) {
  const q = query.trim().toLowerCase();
  if (!q) return rows;
  const byId = new Map(rows.map((r) => [r.page.id, r.page]));
  const keep = new Set<string>();
  for (const { page } of rows) {
    if (page.title.toLowerCase().includes(q) || page.slug.toLowerCase().includes(q)) {
      let cur: WikiPageSummary | undefined = page;
      while (cur && !keep.has(cur.id)) {
        keep.add(cur.id);
        cur = cur.parentId ? byId.get(cur.parentId) : undefined;
      }
    }
  }
  return rows.filter((r) => keep.has(r.page.id));
}

function WikiPreviewDialog({ ver, onClose }: { ver: KnowledgeWikiVersion; onClose: () => void }) {
  const dialog = useDialogClose(onClose);
  return (
    <Dialog
      open={dialog.open}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
      onOpenChange={guardedOpenChange(false, dialog.close)}
    >
      <DialogShell title={`预览 v${ver.version}`} className="max-w-215 sm:max-w-215">
        <Markdown text={ver.markdown} />
      </DialogShell>
    </Dialog>
  );
}

export function WikiGeneratePopover({
  open,
  onOpenChange,
  instruction,
  onInstructionChange,
  hasCurrent,
  disabled,
  generating,
  onGenerate,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  instruction: string;
  onInstructionChange: (value: string) => void;
  hasCurrent: boolean;
  disabled: boolean;
  generating: boolean;
  onGenerate: () => void;
}) {
  return (
    <Pop.Popover open={open} onOpenChange={onOpenChange}>
      <Pop.PopoverTrigger
        render={
          <Button size="sm" disabled={disabled} aria-busy={generating}>
            <Sparkles data-icon="inline-start" aria-hidden="true" />
            AI 生成 / 更新
            <ChevronDown data-icon="inline-end" aria-hidden="true" />
          </Button>
        }
      />
      <Pop.PopoverContent align="end" className="w-84">
        <div className="flex flex-col gap-3">
          <Field className="gap-1.5">
            <FieldLabel htmlFor="wiki-instruction">生成指令（可选）</FieldLabel>
            <Textarea
              id="wiki-instruction"
              value={instruction}
              rows={3}
              disabled={disabled}
              onChange={(e) => onInstructionChange(e.target.value)}
              placeholder="说明这次生成要重点补充、重写或引用的主题…"
            />
          </Field>
          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" disabled={disabled} onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button type="button" size="sm" disabled={disabled} aria-busy={generating} onClick={onGenerate}>
              <Sparkles data-icon="inline-start" aria-hidden="true" />
              {generating ? '提交中…' : hasCurrent ? '重新生成' : '生成草稿'}
            </Button>
          </div>
        </div>
      </Pop.PopoverContent>
    </Pop.Popover>
  );
}

export function WikiVersionSection({
  baseId,
  pageId,
  currentVersionId,
  versions,
  hasCurrent,
  nextCursor,
  loadingOlder,
  canPublish,
  disabled,
  onLoadOlder,
}: {
  baseId: string;
  pageId: string;
  currentVersionId: string | null;
  versions: readonly KnowledgeWikiVersion[];
  hasCurrent: boolean;
  nextCursor: string | null | undefined;
  loadingOlder: boolean;
  canPublish: boolean;
  disabled: boolean;
  onLoadOlder: (cursor: string) => void;
}) {
  const publish = usePublishKnowledgeWikiVersion(baseId);
  const rollback = useRollbackKnowledgeWikiPage(baseId);
  const client = useQueryClient();
  const [sub, setSub] = useState<
    | { kind: 'publish' | 'rollback' | 'preview'; ver: KnowledgeWikiVersion }
    | { kind: 'diff'; from: string; to: string }
    | null
  >(null);
  const busy = disabled || publish.isPending || rollback.isPending;
  const confirmAct = sub?.kind === 'publish' || sub?.kind === 'rollback' ? sub : null;
  const isPub = confirmAct?.kind === 'publish';

  return (
    <>
      <PageSection title="版本" divided>
        {!versions.length && !hasCurrent && (
          <EmptyState variant="idle" scale="inline" icon={<History aria-hidden="true" />} title="还没有版本" />
        )}
        <ul className="flex flex-col">
          {versions.map((v, i) => {
            const prev = versions[i + 1];
            const isCur = v.id === currentVersionId;
            return (
              <li key={v.id} className="flex flex-wrap items-center gap-2 border-b py-2 text-xs last:border-b-0">
                <span className="font-mono text-fg">v{v.version}</span>
                <span className="text-muted-foreground">{v.generatedBy === 'sdk' ? v.model : '人工编辑'}</span>
                <span className="text-muted-foreground">{formatDateTime(v.createdAt)}</span>
                <span className="text-2xs text-muted-foreground">{v.sourceChunkIds.length} 个来源</span>
                <StatusBadge tone={isCur ? 'success' : 'outline'}>{isCur ? '当前发布' : '未设为当前版本'}</StatusBadge>
                <div className="ml-auto flex flex-wrap items-center gap-1">
                  <Button variant="ghost" size="sm" onClick={() => setSub({ kind: 'preview', ver: v })}>
                    预览
                  </Button>
                  {!isCur && prev && (
                    <Button variant="ghost" size="sm" onClick={() => setSub({ kind: 'diff', from: prev.id, to: v.id })}>
                      <GitCompare data-icon="inline-start" aria-hidden="true" /> 对比上一版
                    </Button>
                  )}
                  {!isCur && canPublish && (
                    <>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        onClick={() => setSub({ kind: 'publish', ver: v })}
                      >
                        发布此版本
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        onClick={() => setSub({ kind: 'rollback', ver: v })}
                      >
                        回退到此版本
                      </Button>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
        {nextCursor && (
          <Button
            variant="outline"
            size="sm"
            className="self-start"
            disabled={loadingOlder}
            aria-busy={loadingOlder}
            onClick={() => onLoadOlder(nextCursor)}
          >
            {loadingOlder ? '加载中…' : '加载更早版本'}
          </Button>
        )}
      </PageSection>

      <ConfirmDialog
        open={confirmAct !== null}
        title={isPub ? '发布 Wiki 版本' : '回退 Wiki 版本'}
        description={
          confirmAct
            ? isPub
              ? `将 v${confirmAct.ver.version} 设为当前发布版本；当前版本与历史版本都保留。`
              : `将把 v${confirmAct.ver.version} 的内容复制成新的当前版本；历史版本保留。来源失效时不会回退。`
            : ''
        }
        confirmLabel={isPub ? '发布' : '回退'}
        confirmDisabled={busy}
        tone={isPub ? 'default' : 'danger'}
        onClose={() => setSub(null)}
        onConfirm={async () => {
          if (!confirmAct) return;
          await (isPub ? publish : rollback).mutateAsync({ pageId, versionId: confirmAct.ver.id });
          void client.invalidateQueries({ queryKey: knowledgeKeys.wikiLinks(pageId) });
          toastSuccess(isPub ? '已发布' : '已回退');
        }}
      />
      {sub?.kind === 'preview' && <WikiPreviewDialog ver={sub.ver} onClose={() => setSub(null)} />}
      {sub?.kind === 'diff' && (
        <WikiDiffDialog pageId={pageId} fromVersionId={sub.from} toVersionId={sub.to} onClose={() => setSub(null)} />
      )}
    </>
  );
}

export function WikiLinks({
  pageId,
  pages,
  onSelect,
}: {
  pageId: string;
  pages: WikiPageSummary[];
  onSelect: (id: string) => void;
}) {
  const links = useKnowledgeWikiLinks(pageId);
  const titleOf = (id: string) => pages.find((p) => p.id === id)?.title ?? id;
  if (links.isPending) return null;
  if (links.isError)
    return <ErrorState title="链接没有加载出来" error={links.error} onRetry={() => void links.refetch()} />;
  if (!links.data || (!links.data.outgoing.length && !links.data.incoming.length)) return null;
  const groups = [
    { label: '出链', items: links.data.outgoing.map((l) => ({ id: l.targetPageId, anchor: l.anchor })) },
    { label: '入链', items: links.data.incoming.map((l) => ({ id: l.sourcePageId, anchor: l.anchor })) },
  ];
  return (
    <Disclosure
      label={
        <>
          <Link2 className="size-3.5" aria-hidden="true" /> 链接
        </>
      }
      className="rounded-item border border-line px-3 py-2"
      triggerClassName="text-sm"
    >
      <div className="mt-2 flex flex-col gap-2">
        {groups.map((g) => (
          <div key={g.label} className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">{g.label}</span>
            {!g.items.length ? (
              <span className="text-sm text-muted-foreground">无</span>
            ) : (
              g.items.map((l) =>
                l.id === null ? (
                  <span key={`m:${l.anchor ?? ''}`} className="text-sm text-muted-foreground">
                    目标页不存在{l.anchor ? `#${l.anchor}` : ''}
                  </span>
                ) : (
                  <Button
                    key={`${l.id}:${l.anchor ?? ''}`}
                    variant="ghost"
                    size="sm"
                    className="justify-start"
                    onClick={() => l.id && onSelect(l.id)}
                  >
                    {titleOf(l.id)}
                    {l.anchor && <span className="text-muted-foreground">#{l.anchor}</span>}
                  </Button>
                ),
              )
            )}
          </div>
        ))}
      </div>
    </Disclosure>
  );
}

const wikiCreateSchema = z.object({
  title: z.string().trim().min(1, '请填写标题'),
  slug: slugSchema,
  parentId: z.string(),
});

const parentOpts = (pages: WikiPageSummary[]) => [
  { value: 'null', label: '顶层' },
  ...wikiTreePages(pages).map(({ page: p, depth }) => ({
    value: p.id,
    label: `${'　'.repeat(depth)}${p.title}`,
  })),
];

export function CreateWikiPageDialog({
  baseId,
  pages,
  onClose,
  onCreated,
}: {
  baseId: string;
  pages: WikiPageSummary[];
  onClose: () => void;
  onCreated: (page: { id: string }) => void;
}) {
  const create = useCreateKnowledgeWikiPage(baseId);
  return (
    <FormDialog
      title="新建 Wiki 页面"
      onClose={onClose}
      schema={wikiCreateSchema}
      draft="Wiki 页面草稿会丢失。"
      submitLabel="创建"
      pendingLabel="创建中…"
      defaultValues={{ title: '', slug: '', parentId: 'null' }}
      onSubmit={async (v) => {
        const parentId = v.parentId === 'null' ? null : v.parentId;
        const siblingCount = pages.filter((p) => (p.parentId ?? null) === parentId).length;
        const created = await create.mutateAsync({
          slug: v.slug,
          title: v.title,
          parentId,
          position: siblingCount,
        });
        toastSuccess('Wiki 页面已创建');
        onCreated(created);
      }}
    >
      {(form, { pending }) => (
        <>
          <FormField control={form.control} name="title" label="标题" required disabled={pending} />
          <FormField control={form.control} name="slug" label="Slug" required mono disabled={pending} />
          <SelectField
            control={form.control}
            name="parentId"
            label="上级页面"
            options={parentOpts(pages)}
            disabled={pending}
          />
        </>
      )}
    </FormDialog>
  );
}

function WikiDiffDialog({
  pageId,
  fromVersionId,
  toVersionId,
  onClose,
}: {
  pageId: string;
  fromVersionId: string;
  toVersionId: string;
  onClose: () => void;
}) {
  const diff = useKnowledgeWikiDiff(pageId, fromVersionId, toVersionId);
  const dialog = useDialogClose(onClose);
  return (
    <Dialog
      open={dialog.open}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
      onOpenChange={guardedOpenChange(false, dialog.close)}
    >
      <DialogShell title="版本贡献差异" className="max-w-215 sm:max-w-215">
        {diff.isPending && <LoadingState rows={3} />}
        {diff.isError && (
          <p role="alert" className="text-xs text-danger">
            差异没有加载出来。
          </p>
        )}
        {diff.data && (
          <div className="flex min-w-0 flex-col gap-4">
            <LineDiffColumns addedLines={diff.data.addedLines} removedLines={diff.data.removedLines} />
            <div className="flex flex-wrap gap-4 text-2xs">
              {(
                [
                  ['新增来源', diff.data.addedSourceChunkIds],
                  ['移除来源', diff.data.removedSourceChunkIds],
                ] as const
              ).map(([k, ids]) => (
                <div key={k} className="flex flex-col gap-1">
                  <span className="font-medium text-fg">{k}</span>
                  <span className="text-muted-foreground">{ids.length ? ids.join(', ') : '无'}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </DialogShell>
    </Dialog>
  );
}

const WIDTH = 760;
const HEIGHT = 520;
type Pos = { x: number; y: number; cos: number; sin: number };
const wikiGraphPrim = definePrimitive({
  name: 'wiki-graph',
  options: { positions: 'value', onActivate: 'callback' },
  state: (_o: { positions: ReadonlyMap<string, Pos>; onActivate: (id: string) => void }) => ({
    focused: null as string | null,
  }),
  api: (ctx) => ({
    roving: createRovingFocus(ctx, {
      slot: 'node',
      key: 'focused',
      move: spatialMove({
        rect: (el, k) => {
          const p = ctx.options().positions.get(k);
          return p ? { left: p.x, right: p.x, top: p.y, bottom: p.y } : el.getBoundingClientRect();
        },
      }),
    }),
    activate: (k: string) => ctx.options().onActivate(k),
  }),
  slots: (slot) => ({
    root: slot({ role: 'group' }),
    node: slot<{ value: string }>({
      role: 'button',
      focus: 'roving',
      props: { value: 'string' },
      selects: selects({ focused: ({ key }) => [key, null] }),
      attrs: (s, part) => ({ tabindex: part.api.roving.tabIndex(s, part) }),
      press: ({ api, key }) => api.activate(key),
      on: {
        keydown: (e, { el, api, key }) => {
          if (el && api.roving.keydown(e, el)) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            api.activate(key);
          }
        },
      },
      bind: (el, part) => part.api.roving.bind(el, part),
    }),
  }),
});
const { Root: WikiGraphRoot, Node: WikiGraphNode } = createParts(wikiGraphPrim, { root: 'svg', node: 'g' });

function graphLayout(count: number) {
  const nodeRadius = count <= 24 ? 5 : count <= 90 ? 4 : 3;
  const spacing = nodeRadius * 2 + 8;
  const maxR = HEIGHT / 2 - 40;
  const single = Math.min(WIDTH / 2, HEIGHT / 2) - 70;
  let radii = [single];
  if (Math.floor((2 * Math.PI * single) / spacing) < count) {
    for (let rings = 2; rings <= 8; rings += 1) {
      radii = Array.from({ length: rings }, (_, r) => 60 + ((maxR - 60) * r) / (rings - 1));
      if (radii.reduce((s, r) => s + Math.floor((2 * Math.PI * r) / spacing), 0) >= count) break;
    }
  }
  const slots: Pos[] = [];
  for (const r of radii) {
    const n = Math.min(Math.floor((2 * Math.PI * r) / spacing), count - slots.length);
    for (let i = 0; i < n; i += 1) {
      const a = (i / n) * Math.PI * 2 - Math.PI / 2;
      slots.push({
        x: WIDTH / 2 + r * Math.cos(a),
        y: HEIGHT / 2 + r * Math.sin(a),
        cos: Math.cos(a),
        sin: Math.sin(a),
      });
    }
    if (slots.length >= count) break;
  }
  return { slots, nodeRadius };
}

export function KnowledgeWikiGraph({
  graph,
  onSelectPage,
  onCreatePage,
}: {
  graph: WikiGraph;
  onSelectPage: (id: string) => void;
  onCreatePage?: (() => void) | undefined;
}) {
  const [filter, setFilter] = useState('');
  const [hovered, setHovered] = useState<string | null>(null);
  const q = filter.trim().toLowerCase();
  const visibleNodes = useMemo(
    () => (q ? graph.nodes.filter((n) => n.title.toLowerCase().includes(q)) : graph.nodes),
    [graph.nodes, q],
  );
  const visibleEdges = useMemo(() => {
    const ids = new Set(visibleNodes.map((n) => n.id));
    return graph.edges.filter((e) => ids.has(e.from) && ids.has(e.to));
  }, [graph.edges, visibleNodes]);
  const { positions, nodeRadius } = useMemo(() => {
    const { slots, nodeRadius: r } = graphLayout(visibleNodes.length);
    const map = new Map<string, Pos>();
    visibleNodes.forEach((n, i) => {
      if (slots[i]) map.set(n.id, slots[i]);
    });
    return { positions: map, nodeRadius: r };
  }, [visibleNodes]);
  const connected = useMemo(() => {
    if (!hovered) return null;
    const ids = new Set<string>([hovered]);
    for (const e of graph.edges) {
      if (e.from === hovered) ids.add(e.to);
      else if (e.to === hovered) ids.add(e.from);
    }
    return ids;
  }, [graph.edges, hovered]);

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <SearchInput
        value={filter}
        onChange={setFilter}
        label="按标题筛选 Wiki 页面"
        placeholder="筛选页面…"
        className="max-w-72"
      />
      {graph.truncated && <p className="text-xs text-muted-foreground">仅显示前 300 个页面</p>}
      {!graph.nodes.length ? (
        <EmptyState
          variant="idle"
          scale="panel"
          icon={<Network aria-hidden="true" />}
          title="图谱暂无节点"
          description="创建 Wiki 页面并建立引用后，页面关系会展示在这里。"
          {...(onCreatePage
            ? {
                action: (
                  <Button variant="outline" size="sm" onClick={onCreatePage}>
                    新建页面
                  </Button>
                ),
              }
            : {})}
        />
      ) : !visibleNodes.length ? (
        <EmptyState
          variant="filter"
          scale="inline"
          title="没有匹配的页面"
          activeFilters={mkChip('q', '关键词', filter.trim(), () => setFilter(''))}
          action={
            <Button variant="outline" size="sm" onClick={() => setFilter('')}>
              清除筛选
            </Button>
          }
        />
      ) : (
        <WikiGraphRoot
          positions={positions}
          onActivate={onSelectPage}
          viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
          aria-label={`Wiki 链接图谱：${graph.nodes.length} 个页面，${graph.edges.length} 条链接`}
          className="w-full"
        >
          {visibleEdges.map((e) => {
            const from = positions.get(e.from);
            const to = positions.get(e.to);
            if (!from || !to) return null;
            return (
              <line
                key={`${e.from}:${e.to}`}
                x1={from.x}
                y1={from.y}
                x2={to.x}
                y2={to.y}
                strokeWidth={1}
                className={cn(
                  'transition-opacity',
                  hovered === null
                    ? 'stroke-line opacity-70'
                    : e.from === hovered || e.to === hovered
                      ? 'stroke-fg opacity-100'
                      : 'stroke-line opacity-15',
                )}
              />
            );
          })}
          {visibleNodes.map((n) => {
            const pos = positions.get(n.id);
            if (!pos) return null;
            const active = hovered === n.id;
            return (
              <WikiGraphNode
                key={n.id}
                value={n.id}
                aria-label={`打开页面：${n.title}`}
                className={cn(
                  'cursor-pointer outline-none transition-opacity',
                  connected && !connected.has(n.id) ? 'opacity-30' : 'opacity-100',
                )}
                onMouseEnter={() => setHovered(n.id)}
                onMouseLeave={() => setHovered(null)}
                onFocus={() => setHovered(n.id)}
                onBlur={() => setHovered(null)}
              >
                <title>{n.title}</title>
                <circle
                  cx={pos.x}
                  cy={pos.y}
                  r={active ? nodeRadius + 2 : nodeRadius}
                  className={cn('fill-fg transition-[r,stroke,stroke-width]', active && 'stroke-fg stroke-2')}
                />
                <text
                  x={pos.x + pos.cos * (nodeRadius + 8)}
                  y={pos.y + pos.sin * (nodeRadius + 8) + 3}
                  textAnchor={pos.cos > 0.1 ? 'start' : pos.cos < -0.1 ? 'end' : 'middle'}
                  className="fill-muted-foreground text-2xs"
                >
                  {n.title.length > 16 ? `${n.title.slice(0, 15)}…` : n.title}
                </text>
              </WikiGraphNode>
            );
          })}
        </WikiGraphRoot>
      )}
    </div>
  );
}
