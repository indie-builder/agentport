import { useQueryClient } from '@tanstack/react-query';
import { createRovingFocus, definePrimitive, selects, spatialMove } from '@ui-sdk/core';
import { createParts } from '@ui-sdk/react/primitive';
import { Network } from 'lucide-react';
import { useMemo, useState } from 'react';
import { z } from 'zod';
import {
  errorMessage,
  type KnowledgeWikiPageDetail,
  type KnowledgeWikiGraph as WikiGraph,
} from '../../../lib/api.js';
import { cn } from '../../../lib/cn.js';
import * as Q from '../../../lib/queries.js';
import { buildFilterChips } from '../../../lib/search.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';
import { useZodForm } from '../../../lib/use-zod-form.js';
import { FormField, RhfInput, RhfNumber, RhfSelect } from '../../form-fields.js';
import { DiffViewerDialog } from '../../list-scaffold.js';
import { SearchInput } from '../../search-input.js';
import { EmptyState } from '../../states.js';
import { Button } from '../../ui/button.js';
import { FieldGroup } from '../../ui/field.js';
import { Textarea } from '../../ui/textarea.js';
import {
  KbFormDialog,
  ReloadableFormDialog,
  useDialogControl,
  type WikiPageSummary,
  wikiTreePages,
} from '../knowledge-shared.js';

const posSchema = z
  .number()
  .int('需为非负整数')
  .min(0, '需为非负整数')
  .nullable()
  .refine((v): v is number => v !== null, '需为非负整数');
const organizeSchema = z.object({ parentId: z.string(), position: posSchema });
const pageSchema = z.object({
  title: z.string().trim().min(1, '请填写标题'),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-_]*$/, '仅允许小写字母、数字、- 和 _'),
  parentId: z.string(),
  position: posSchema,
});

const parentOpts = (pages: WikiPageSummary[]) => [
  { value: 'null', label: '顶层' },
  ...wikiTreePages(pages).map(({ page, depth }) => ({
    value: page.id,
    label: `${'　'.repeat(depth)}${page.title}`,
  })),
];

export function WikiOrganizeDialog({
  baseId,
  page,
  pages,
  onClose,
}: {
  baseId: string;
  page: KnowledgeWikiPageDetail;
  pages: WikiPageSummary[];
  onClose: () => void;
}) {
  const save = Q.useSaveKnowledgeWikiPage(baseId);
  const { finishRef, done } = useDialogControl(onClose);
  const { control, handleSubmit, formState } = useZodForm(organizeSchema, {
    defaultValues: { parentId: page.parentId ?? 'null', position: page.position ?? 0 },
  });
  const [expectedVersion] = useState(() => page.versions[0]?.id ?? null);
  const [error, setError] = useState<string | null>(null);
  const descendants = new Set<string>();
  const collect = (id: string) => {
    descendants.add(id);
    for (const c of pages) if ((c.parentId ?? null) === id) collect(c.id);
  };
  collect(page.id);
  const options = parentOpts(pages.filter((i) => !descendants.has(i.id)));
  const fp = { control, disabled: save.isPending, className: 'gap-1.5' };

  const submit = handleSubmit((v) => {
    if (v.position === null) return;
    setError(null);
    save.mutate(
      {
        pageId: page.id,
        patch: {
          parentId: v.parentId === 'null' ? null : v.parentId,
          position: v.position,
          expectedVersion,
        },
      },
      { ...done('Wiki 目录已更新'), onError: (r) => setError(errorMessage(r)) },
    );
  });

  return (
    <KbFormDialog
      onClose={onClose}
      title="组织 Wiki 页面"
      size="md"
      isDirty={formState.isDirty}
      isSubmitting={save.isPending}
      error={error}
      onSubmit={submit}
      draft="目录设置会丢失。"
      finishRef={finishRef}
    >
      <FieldGroup className="grid gap-3 sm:grid-cols-2">
        <RhfSelect {...fp} name="parentId" id="wiki-parent" label="上级页面" options={options} />
        <RhfNumber
          {...fp}
          name="position"
          id="wiki-position"
          label="排序"
          min={0}
          step={1}
          inputMode="numeric"
        />
      </FieldGroup>
    </KbFormDialog>
  );
}

export function WikiDiffDialog({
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
  const diff = Q.useKnowledgeWikiDiff(pageId, fromVersionId, toVersionId);
  return (
    <DiffViewerDialog
      onClose={onClose}
      title="版本贡献差异"
      addedLines={diff.data?.addedLines ?? []}
      removedLines={diff.data?.removedLines ?? []}
      isLoading={diff.isPending}
      error={diff.isError ? diff.error : undefined}
      onRetry={() => void diff.refetch()}
      footerSlot={
        diff.data ? (
          <div className="flex flex-wrap gap-4 text-2xs">
            {(
              [
                ['新增来源', diff.data.addedSourceChunkIds],
                ['移除来源', diff.data.removedSourceChunkIds],
              ] as const
            ).map(([label, ids]) => (
              <div key={label} className="flex flex-col gap-1">
                <span className="font-medium text-fg">{label}</span>
                <span className="text-muted-foreground">
                  {ids.length === 0 ? '无' : ids.join(', ')}
                </span>
              </div>
            ))}
          </div>
        ) : null
      }
    />
  );
}

export function CreateWikiPageDialog({
  baseId,
  pages,
  initialParentId,
  onClose,
  onCreated,
}: {
  baseId: string;
  pages: WikiPageSummary[];
  initialParentId: string | null;
  onClose: () => void;
  onCreated: (page: { id: string }) => void;
}) {
  const create = Q.useCreateKnowledgeWikiPage(baseId);
  const { finishRef } = useDialogControl(onClose);
  const { control, handleSubmit, formState } = useZodForm(pageSchema, {
    defaultValues: { title: '', slug: '', parentId: initialParentId ?? 'null', position: 0 },
  });
  const fp = { control, disabled: create.isPending, className: 'gap-1.5' };
  const submit = handleSubmit((v) => {
    if (v.position === null) return;
    create.mutate(
      {
        slug: v.slug,
        title: v.title,
        parentId: v.parentId === 'null' ? null : v.parentId,
        position: v.position,
      },
      {
        onSuccess: (p) => {
          toastSuccess('Wiki 页面已创建');
          onCreated(p);
          finishRef.current();
        },
        onError: toastError,
      },
    );
  });

  return (
    <KbFormDialog
      onClose={onClose}
      title="新建 Wiki 页面"
      size="md"
      isDirty={formState.isDirty}
      isSubmitting={create.isPending}
      submitLabel="创建"
      submittingLabel="创建中…"
      onSubmit={submit}
      draft="Wiki 页面草稿会丢失。"
      finishRef={finishRef}
    >
      <FieldGroup>
        <RhfInput {...fp} name="title" id="wiki-title" label="标题" required />
        <RhfInput
          {...fp}
          name="slug"
          id="wiki-slug"
          label="Slug"
          required
          inputClassName="font-mono"
        />
      </FieldGroup>
      <FieldGroup className="grid gap-3 sm:grid-cols-2">
        <RhfSelect
          {...fp}
          name="parentId"
          id="wiki-create-parent"
          label="上级页面"
          options={parentOpts(pages)}
        />
        <RhfNumber
          {...fp}
          name="position"
          id="wiki-create-position"
          label="排序"
          min={0}
          step={1}
          inputMode="numeric"
        />
      </FieldGroup>
    </KbFormDialog>
  );
}

export function WikiMarkdownDialog({
  baseId,
  pageId,
  expectedVersion,
  markdown,
  onClose,
  onReload,
}: {
  baseId: string;
  pageId: string;
  expectedVersion: string | null;
  markdown: string;
  onClose: () => void;
  onReload: () => Promise<void>;
}) {
  const save = Q.useSaveKnowledgeWikiPage(baseId);
  const qc = useQueryClient();
  const [value, setValue] = useState(markdown);
  const [error, setError] = useState<string | null>(null);
  const { finishRef, done } = useDialogControl(onClose);

  return (
    <ReloadableFormDialog
      title="编辑 Wiki 正文"
      formId="wiki-markdown-form"
      draft="Wiki 正文草稿会丢失。"
      isDirty={value !== markdown}
      isSubmitting={save.isPending}
      submitDisabled={value.trim() === '' || value === markdown}
      submitLabel="保存草稿"
      hasError={error !== null}
      confirmBeforeReload
      reloadTitle="重新加载 Wiki 正文"
      reloadDescription="当前草稿会被放弃，编辑器改为显示最新已发布版本。"
      reloadConfirmLabel="重新加载"
      finishRef={finishRef}
      onReload={onReload}
      onClose={onClose}
      onSubmit={() => {
        setError(null);
        save.mutate(
          { pageId, patch: { markdown: value, expectedVersion } },
          {
            ...done(
              'Wiki 草稿已保存，发布后才会上线',
              () => void qc.invalidateQueries({ queryKey: Q.knowledgeKeys.wikiLinks(pageId) }),
            ),
            onError: (r) => setError(errorMessage(r)),
          },
        );
      }}
    >
      <FormField
        label="Markdown"
        htmlFor="knowledge-wiki-markdown"
        error={error}
        errorId="knowledge-wiki-markdown-error"
        className="gap-1.5"
      >
        <Textarea
          id="knowledge-wiki-markdown"
          value={value}
          rows={14}
          disabled={save.isPending}
          aria-invalid={error !== null}
          aria-describedby={error !== null ? 'knowledge-wiki-markdown-error' : undefined}
          onChange={(e) => setValue(e.target.value)}
          className="font-mono"
        />
      </FormField>
    </ReloadableFormDialog>
  );
}

const WIDTH = 760;
const HEIGHT = 520;
const CX = WIDTH / 2;
const CY = HEIGHT / 2;
type Pos = { x: number; y: number; cos: number; sin: number };
type GraphOpts = { positions: ReadonlyMap<string, Pos>; onActivate: (pageId: string) => void };

const wikiGraph = definePrimitive({
  name: 'wiki-graph',
  options: { positions: 'value', onActivate: 'callback' },
  state: (_options: GraphOpts) => ({ focused: null as string | null }),
  api: (context) => ({
    roving: createRovingFocus(context, {
      slot: 'node',
      key: 'focused',
      move: spatialMove({
        rect: (el, key) => {
          const p = context.options().positions.get(key);
          return p ? { left: p.x, right: p.x, top: p.y, bottom: p.y } : el.getBoundingClientRect();
        },
      }),
    }),
    activate: (key: string) => context.options().onActivate(key),
  }),
  slots: (slot) => ({
    root: slot({ role: 'group' }),
    node: slot<{ value: string }>({
      role: 'button',
      focus: 'roving',
      props: { value: 'string' },
      selects: selects({ focused: ({ key }) => [key, null] }),
      attrs: (state, part) => ({ tabindex: part.api.roving.tabIndex(state, part) }),
      press: ({ api, key }) => api.activate(key),
      on: {
        keydown: (event, { el, api, key }) => {
          if (el && api.roving.keydown(event, el)) return;
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          api.activate(key);
        },
      },
      bind: (el, part) => part.api.roving.bind(el, part),
    }),
  }),
});

const { Root: WikiGraphRoot, Node: WikiGraphNode } = createParts(wikiGraph, {
  root: 'svg',
  node: 'g',
});

function graphLayout(count: number) {
  const nodeRadius = count <= 24 ? 5 : count <= 90 ? 4 : 3;
  const spacing = nodeRadius * 2 + 8;
  const maxR = HEIGHT / 2 - 40;
  const single = Math.min(CX, CY) - 70;
  let radii = [single];
  if (Math.floor((2 * Math.PI * single) / spacing) < count) {
    for (let rings = 2; rings <= 8; rings += 1) {
      radii = Array.from({ length: rings }, (_, r) => 60 + ((maxR - 60) * r) / (rings - 1));
      if (radii.reduce((sum, r) => sum + Math.floor((2 * Math.PI * r) / spacing), 0) >= count)
        break;
    }
  }
  const slots: Pos[] = [];
  for (const radius of radii) {
    const onRing = Math.min(Math.floor((2 * Math.PI * radius) / spacing), count - slots.length);
    for (let i = 0; i < onRing; i += 1) {
      const a = (i / onRing) * Math.PI * 2 - Math.PI / 2;
      const cos = Math.cos(a);
      const sin = Math.sin(a);
      slots.push({ x: CX + radius * cos, y: CY + radius * sin, cos, sin });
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
  onSelectPage: (pageId: string) => void;
  onCreatePage?: (() => void) | undefined;
}) {
  const [filter, setFilter] = useState('');
  const [hovered, setHovered] = useState<string | null>(null);
  const query = filter.trim().toLowerCase();
  const visibleNodes = useMemo(
    () => (query ? graph.nodes.filter((n) => n.title.toLowerCase().includes(query)) : graph.nodes),
    [graph.nodes, query],
  );
  const visibleEdges = useMemo(() => {
    const ids = new Set(visibleNodes.map((n) => n.id));
    return graph.edges.filter((e) => ids.has(e.from) && ids.has(e.to));
  }, [graph.edges, visibleNodes]);
  const { positions, nodeRadius } = useMemo(() => {
    const { slots, nodeRadius: r } = graphLayout(visibleNodes.length);
    const map = new Map<string, Pos>();
    visibleNodes.forEach((n, i) => {
      const slot = slots[i];
      if (slot) map.set(n.id, slot);
    });
    return { positions: map, nodeRadius: r };
  }, [visibleNodes]);
  const connected = useMemo(() => {
    if (hovered === null) return null;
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
      {graph.truncated ? (
        <p className="text-xs text-muted-foreground">仅显示前 300 个页面</p>
      ) : null}
      {graph.nodes.length === 0 ? (
        <EmptyState
          variant="idle"
          scale="panel"
          icon={<Network aria-hidden="true" />}
          title="图谱暂无节点"
          description="创建 Wiki 页面并建立引用后，页面关系会展示在这里。"
          action={
            onCreatePage ? (
              <Button variant="outline" size="sm" onClick={onCreatePage}>
                新建页面
              </Button>
            ) : undefined
          }
        />
      ) : visibleNodes.length === 0 ? (
        <EmptyState
          variant="filter"
          scale="inline"
          title="没有匹配的页面"
          activeFilters={buildFilterChips([
            filter.trim() !== '' && {
              key: 'q',
              label: '关键词',
              value: filter.trim(),
              onRemove: () => setFilter(''),
            },
          ])}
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
          {visibleEdges.map((edge) => {
            const from = positions.get(edge.from);
            const to = positions.get(edge.to);
            if (!from || !to) return null;
            return (
              <line
                key={`${edge.from}:${edge.to}`}
                x1={from.x}
                y1={from.y}
                x2={to.x}
                y2={to.y}
                strokeWidth={1}
                className={cn(
                  'transition-opacity',
                  hovered === null
                    ? 'stroke-line opacity-70'
                    : edge.from === hovered || edge.to === hovered
                      ? 'stroke-fg opacity-100'
                      : 'stroke-line opacity-15',
                )}
              />
            );
          })}
          {visibleNodes.map((node) => {
            const pos = positions.get(node.id);
            if (!pos) return null;
            const active = hovered === node.id;
            const dimmed = connected !== null && !connected.has(node.id);
            const anchor = pos.cos > 0.1 ? 'start' : pos.cos < -0.1 ? 'end' : 'middle';
            return (
              <WikiGraphNode
                key={node.id}
                value={node.id}
                aria-label={`打开页面：${node.title}`}
                className={cn(
                  'cursor-pointer outline-none transition-opacity',
                  dimmed ? 'opacity-30' : 'opacity-100',
                )}
                onMouseEnter={() => setHovered(node.id)}
                onMouseLeave={() => setHovered(null)}
                onFocus={() => setHovered(node.id)}
                onBlur={() => setHovered(null)}
              >
                <title>{node.title}</title>
                <circle
                  cx={pos.x}
                  cy={pos.y}
                  r={active ? nodeRadius + 2 : nodeRadius}
                  className={cn('fill-fg transition-all', active && 'stroke-fg stroke-2')}
                />
                <text
                  x={pos.x + pos.cos * (nodeRadius + 8)}
                  y={pos.y + pos.sin * (nodeRadius + 8) + 3}
                  textAnchor={anchor}
                  className="fill-muted-foreground text-2xs"
                >
                  {node.title.length > 16 ? `${node.title.slice(0, 15)}…` : node.title}
                </text>
              </WikiGraphNode>
            );
          })}
        </WikiGraphRoot>
      )}
    </div>
  );
}
