import { slugSchema } from '@agentport/shared';
import { useQueryClient } from '@tanstack/react-query';
import { createRovingFocus, definePrimitive, selects, spatialMove } from '@ui-sdk/core';
import { createParts } from '@ui-sdk/react/primitive';
import { Network } from 'lucide-react';
import { useMemo, useState } from 'react';
import { type Control, Controller, type FieldPath, type FieldValues } from 'react-hook-form';
import { z } from 'zod';

import { errorMessage, type KnowledgeWikiGraph as WikiGraph, type KnowledgeWikiPageDetail } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { guardedOpenChange, useDialogClose } from '../../lib/dialog-guard.js';
import {
  knowledgeKeys,
  useCreateKnowledgeWikiPage,
  useKnowledgeWikiDiff,
  useSaveKnowledgeWikiPage,
} from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { ConfirmDialog } from '../confirm-dialog.js';
import { DialogShell } from '../dialog-shell.js';
import { FormDialog, FormField, SelectField, TextareaField } from '../form-dialog.js';
import { SearchInput } from '../search-input.js';
import { EmptyState, LoadingState, mkChip } from '../states.js';
import { Button } from '../ui/button.js';
import { Dialog } from '../ui/dialog.js';
import { FieldError, FieldGroup } from '../ui/field.js';
import { LineDiffColumns, NumericStepField } from './knowledge-common.js';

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

const posSchema = z
  .string()
  .refine((v) => v.trim() !== '' && Number.isInteger(Number(v)) && Number(v) >= 0, '需为非负整数');
const wikiOrganizeSchema = z.object({ parentId: z.string(), position: posSchema });
const wikiCreateSchema = z.object({
  title: z.string().trim().min(1, '请填写标题'),
  slug: slugSchema,
  parentId: z.string(),
  position: posSchema,
});

const parentOpts = (pages: WikiPageSummary[], exclude?: Set<string>) => [
  { value: 'null', label: '顶层' },
  ...wikiTreePages(exclude ? pages.filter((p) => !exclude.has(p.id)) : pages).map(({ page: p, depth }) => ({
    value: p.id,
    label: `${'　'.repeat(depth)}${p.title}`,
  })),
];

const PositionField = <T extends FieldValues>(p: {
  control: Control<T>;
  name: FieldPath<T>;
  id: string;
  disabled: boolean;
}) => (
  <Controller
    control={p.control}
    name={p.name}
    render={({ field, fieldState }) => {
      const s = String(field.value ?? '');
      const n = s.trim() ? Number(s) : Number.NaN;
      return (
        <NumericStepField
          id={p.id}
          label="排序"
          value={Number.isFinite(n) ? n : null}
          disabled={p.disabled}
          invalid={Boolean(fieldState.error)}
          error={fieldState.error?.message}
          inputRef={field.ref}
          onBlur={field.onBlur}
          inputMode="numeric"
          onChange={(next) => field.onChange(next === null ? '' : String(next))}
        />
      );
    }}
  />
);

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
  const save = useSaveKnowledgeWikiPage(baseId);
  const [expectedVersion] = useState(() => page.versions[0]?.id ?? null);
  const desc = new Set<string>();
  const walk = (id: string) => {
    desc.add(id);
    for (const c of pages) if ((c.parentId ?? null) === id) walk(c.id);
  };
  walk(page.id);
  return (
    <FormDialog
      title="组织 Wiki 页面"
      onClose={onClose}
      schema={wikiOrganizeSchema}
      draft="目录设置会丢失。"
      defaultValues={{ parentId: page.parentId ?? 'null', position: String(page.position ?? 0) }}
      onSubmit={async (v) => {
        await save.mutateAsync({
          pageId: page.id,
          patch: { parentId: v.parentId === 'null' ? null : v.parentId, position: Number(v.position), expectedVersion },
        });
        toastSuccess('Wiki 目录已更新');
      }}
    >
      {(form, { pending }) => (
        <FieldGroup className="grid gap-3 sm:grid-cols-2">
          <SelectField
            control={form.control}
            name="parentId"
            label="上级页面"
            options={parentOpts(pages, desc)}
            disabled={pending}
          />
          <PositionField control={form.control} name="position" id="wiki-position" disabled={pending} />
        </FieldGroup>
      )}
    </FormDialog>
  );
}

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
      defaultValues={{ title: '', slug: '', parentId: 'null', position: '0' }}
      onSubmit={async (v) => {
        const created = await create.mutateAsync({
          slug: v.slug,
          title: v.title,
          parentId: v.parentId === 'null' ? null : v.parentId,
          position: Number(v.position),
        });
        toastSuccess('Wiki 页面已创建');
        onCreated(created);
      }}
    >
      {(form, { pending }) => (
        <>
          <FormField control={form.control} name="title" label="标题" required disabled={pending} />
          <FormField control={form.control} name="slug" label="Slug" required mono disabled={pending} />
          <FieldGroup className="grid gap-3 sm:grid-cols-2">
            <SelectField
              control={form.control}
              name="parentId"
              label="上级页面"
              options={parentOpts(pages)}
              disabled={pending}
            />
            <PositionField control={form.control} name="position" id="wiki-create-position" disabled={pending} />
          </FieldGroup>
        </>
      )}
    </FormDialog>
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

const wikiMarkdownSchema = z.object({ markdown: z.string().trim().min(1) });

export function WikiMarkdownDialog(p: {
  baseId: string;
  pageId: string;
  expectedVersion: string | null;
  markdown: string;
  onClose: () => void;
  onReload: () => Promise<void>;
}) {
  const save = useSaveKnowledgeWikiPage(p.baseId);
  const client = useQueryClient();
  const [hasErr, setHasErr] = useState(false);
  const [confirmReload, setConfirmReload] = useState(false);
  const [reloadErr, setReloadErr] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);

  return (
    <>
      <FormDialog
        title="编辑 Wiki 正文"
        onClose={p.onClose}
        schema={wikiMarkdownSchema}
        draft="Wiki 正文草稿会丢失。"
        submitLabel="保存草稿"
        pending={reloading}
        defaultValues={{ markdown: p.markdown }}
        onSubmit={async (v) => {
          setHasErr(false);
          try {
            await save.mutateAsync({
              pageId: p.pageId,
              patch: { markdown: v.markdown, expectedVersion: p.expectedVersion },
            });
            void client.invalidateQueries({ queryKey: knowledgeKeys.wikiLinks(p.pageId) });
            toastSuccess('Wiki 草稿已保存，发布后才会上线');
          } catch (err) {
            setHasErr(true);
            throw err;
          }
        }}
      >
        {(form, { pending }) => (
          <>
            <TextareaField
              control={form.control}
              name="markdown"
              label="Markdown"
              rows={14}
              mono
              required
              disabled={pending}
            />
            {hasErr && (
              <div className="flex justify-end">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={pending}
                  onClick={() => {
                    setConfirmReload(true);
                    setReloadErr(null);
                  }}
                >
                  重新加载
                </Button>
              </div>
            )}
          </>
        )}
      </FormDialog>
      <ConfirmDialog
        open={confirmReload}
        title="重新加载 Wiki 正文"
        description="当前草稿会被放弃，编辑器改为显示最新已发布版本。"
        confirmLabel="重新加载"
        confirmDisabled={reloading}
        onClose={() => {
          setConfirmReload(false);
          setReloadErr(null);
        }}
        onConfirm={async () => {
          setReloadErr(null);
          setReloading(true);
          try {
            await p.onReload();
            p.onClose();
          } finally {
            setReloading(false);
          }
        }}
        onError={(err) => setReloadErr(errorMessage(err))}
      >
        {reloadErr && <FieldError>{reloadErr}</FieldError>}
      </ConfirmDialog>
    </>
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
