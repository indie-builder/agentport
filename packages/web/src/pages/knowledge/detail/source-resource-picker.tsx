import type {
  KnowledgeSourceBrowseInput,
  KnowledgeSourceBrowseResult,
  KnowledgeSourceResourceItem,
} from '@agentport/shared';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { Check, ChevronDown, ChevronRight, ExternalLink, FolderTree, Loader2, RefreshCw } from 'lucide-react';
import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { DialogShell } from '../../../components/dialog-shell.js';
import { SearchInput } from '../../../components/search-input.js';
import { EmptyState } from '../../../components/states.js';
import { StatusBadge } from '../../../components/status-badge.js';
import { Button } from '../../../components/ui/button.js';
import { Checkbox } from '../../../components/ui/checkbox.js';
import { Dialog } from '../../../components/ui/dialog.js';
import { errorMessage } from '../../../lib/api.js';
import { cn } from '../../../lib/cn.js';
import { useDialogClose } from '../../../lib/dialog-guard.js';
import { rpc } from '../../../lib/orpc.js';
import { CONNECTORS, type ConnectorSpec, RANGE_META, type RangeKind, type SourceType } from './source-connectors.js';

const REMOTE_TREE_CONNECTORS: ReadonlySet<SourceType> = new Set([
  'feishu_wiki',
  'feishu_drive',
  'lark_wiki',
  'lark_drive',
  'notion',
  'confluence',
  'github',
  'gitlab',
  'yuque',
]);

export const supportsRemoteResourceTree = (type: SourceType): boolean => REMOTE_TREE_CONNECTORS.has(type);

const WIZARD_STEPS = [
  { step: 1, label: '凭证与连接' },
  { step: 2, label: '选择同步范围' },
  { step: 3, label: '定时计划与删除策略' },
] as const;

export function SourceStepNav({
  step,
  editing,
  pending,
  onSelect,
}: {
  step: 1 | 2 | 3;
  editing: boolean;
  pending: boolean;
  onSelect: (next: 1 | 2 | 3) => void;
}) {
  return (
    <nav aria-label="配置步骤" className="grid grid-cols-3 gap-2">
      {WIZARD_STEPS.map((ws) => {
        const active = step === ws.step;
        const done = step > ws.step;
        const clickable = editing || ws.step < step;
        return (
          <button
            key={ws.step}
            type="button"
            disabled={!clickable || pending}
            aria-current={active ? 'step' : undefined}
            onClick={() => clickable && onSelect(ws.step)}
            className={cn(
              'flex items-center gap-2 rounded-item border px-3 py-2 text-left text-xs outline-none transition-colors duration-150 ease-out-soft focus-visible:ring-2 focus-visible:ring-ring',
              active
                ? 'border-line-strong bg-selected font-medium text-fg'
                : done
                  ? 'border-line bg-sunken/60 text-fg hover:bg-hover'
                  : 'border-line bg-surface text-muted-foreground',
              clickable && !active && 'cursor-pointer hover:bg-hover',
            )}
          >
            <span
              className={cn(
                'flex size-5 shrink-0 items-center justify-center rounded-full font-mono text-2xs tabular-nums',
                active
                  ? 'bg-primary text-primary-foreground'
                  : done
                    ? 'bg-success-soft text-success'
                    : 'bg-sunken text-muted-foreground',
              )}
            >
              {done ? <Check className="size-3" aria-hidden="true" /> : ws.step}
            </span>
            <span className="truncate">{ws.label}</span>
          </button>
        );
      })}
    </nav>
  );
}

export function SourceSummaryCard({
  providerLabel,
  name,
  cron,
  enabledRanges,
}: {
  providerLabel: string;
  name: string;
  cron: string;
  enabledRanges: ReadonlyArray<{
    kind: string;
    externalId: string;
    ref: string;
    pathsText: string;
    label?: string | undefined;
  }>;
}) {
  return (
    <div className="flex flex-col gap-2 rounded-item border border-line bg-sunken/40 p-3.5 text-xs">
      <span className="font-medium text-fg">配置确认</span>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5">
        {(
          [
            ['连接器', providerLabel, false],
            ['来源名称', name || '—', false],
            ['启用范围', `${enabledRanges.length} 个`, false],
            ['定时计划', cron.trim() || '仅手动同步', true],
          ] as const
        ).map(([k, v, mono]) => (
          <div key={k} className="flex gap-2">
            <dt className="text-muted-foreground">{k}</dt>
            <dd className={cn('truncate text-fg', mono && 'font-mono')}>{v}</dd>
          </div>
        ))}
      </dl>
      {enabledRanges.length > 0 && (
        <div className="flex flex-wrap gap-1.5 pt-1">
          {enabledRanges.slice(0, 6).map((r) => (
            <span
              key={`${r.kind}:${r.externalId}:${r.ref}:${r.pathsText}`}
              className="rounded-tag bg-chip px-2 py-0.5 text-2xs text-fg"
            >
              {r.label ?? r.externalId}
            </span>
          ))}
          {enabledRanges.length > 6 && (
            <span className="text-2xs text-muted-foreground">+{enabledRanges.length - 6} 项</span>
          )}
        </div>
      )}
    </div>
  );
}

export function SourcePickerDialog({ onPick, onClose }: { onPick: (t: SourceType) => void; onClose: () => void }) {
  const dialog = useDialogClose(onClose);
  return (
    <Dialog
      open={dialog.open}
      onOpenChange={(n) => !n && dialog.close()}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
    >
      <DialogShell
        title="新建数据源 · 选择连接器"
        description="支持目录树勾选的连接器可在第 2 步直接浏览并勾选远端空间、目录或仓库。"
        className="max-w-215 sm:max-w-215"
        footer={
          <div className="flex justify-end">
            <Button type="button" variant="outline" onClick={dialog.close}>
              取消
            </Button>
          </div>
        }
      >
        <div className="grid gap-2 sm:grid-cols-2">
          {(Object.entries(CONNECTORS) as Array<[SourceType, ConnectorSpec]>).map(([t, sp]) => (
            <ButtonPrimitive
              key={t}
              type="button"
              onClick={() => onPick(t)}
              className="flex items-start gap-3 rounded-item border border-line bg-surface p-3 text-left outline-none transition-colors duration-150 ease-out-soft hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="flex size-9 shrink-0 items-center justify-center rounded-item border border-line bg-sunken text-muted-foreground">
                <sp.icon className="size-4" aria-hidden="true" />
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex flex-wrap items-center gap-1.5">
                  <span className="text-sm font-medium text-fg">{sp.label}</span>
                  {supportsRemoteResourceTree(t) && <StatusBadge tone="outline">支持目录树</StatusBadge>}
                </span>
                <span className="line-clamp-2 text-xs text-muted-foreground">{sp.description}</span>
              </span>
            </ButtonPrimitive>
          ))}
        </div>
      </DialogShell>
    </Dialog>
  );
}

export type PickedSourceResource = {
  kind: RangeKind;
  externalId: string;
  label: string;
};

type BranchState = {
  items: KnowledgeSourceResourceItem[];
  nextCursor: string | null;
  loading: boolean;
  error: string | null;
  loaded: boolean;
};

const ROOT_KEY = '__root__';
const EMPTY_BRANCH: BranchState = { items: [], nextCursor: null, loading: false, error: null, loaded: false };
const resourceKey = (kind: string, externalId: string) => `${kind}:${externalId}`;

function safeExternalUrl(raw: string | null | undefined): string | null {
  if (!raw || !URL.canParse(raw)) return null;
  const u = new URL(raw);
  return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : null;
}

export function SourceResourcePicker({
  baseId,
  type,
  config,
  secrets,
  connectionId,
  selectedKeys,
  disabled = false,
  onToggle,
  onSwitchToManual,
}: {
  baseId: string;
  type: SourceType;
  config: Record<string, unknown>;
  secrets?: Record<string, string> | undefined;
  connectionId?: string | undefined;
  selectedKeys: ReadonlySet<string>;
  disabled?: boolean;
  onToggle: (resource: PickedSourceResource, checked: boolean) => void;
  onSwitchToManual?: (() => void) | undefined;
}) {
  const [treeState, setTreeState] = useState<{
    key: string;
    branches: Record<string, BranchState>;
    expanded: ReadonlySet<string>;
    unsupportedMsg: string | null;
  }>({ key: '', branches: {}, expanded: new Set(), unsupportedMsg: null });
  const [refreshSeq, setRefreshSeq] = useState(0);
  const [filter, setFilter] = useState('');
  const abortRef = useRef<AbortController | null>(null);

  const scopeKey = `${baseId}|${type}|${connectionId ?? ''}|${JSON.stringify(config)}|${JSON.stringify(secrets ?? {})}|${refreshSeq}`;
  const branches = useMemo(
    () => (treeState.key === scopeKey ? treeState.branches : {}),
    [scopeKey, treeState.branches, treeState.key],
  );
  const expanded = useMemo(
    () => (treeState.key === scopeKey ? treeState.expanded : new Set<string>()),
    [scopeKey, treeState.expanded, treeState.key],
  );
  const unsupportedMsg = treeState.key === scopeKey ? treeState.unsupportedMsg : null;

  const applyBranchSuccess = useCallback(
    (key: string, cursor: string | undefined, res: KnowledgeSourceBrowseResult) => {
      setTreeState((prev) => {
        const base =
          prev.key === scopeKey
            ? prev
            : { key: scopeKey, branches: {}, expanded: new Set<string>(), unsupportedMsg: null };
        if (!res.supported) {
          return {
            ...base,
            unsupportedMsg: res.message ?? '当前连接器暂不支持远端目录浏览，请切换至手动填写 ID。',
            branches: {
              ...base.branches,
              [key]: { items: [], nextCursor: null, loading: false, error: null, loaded: true },
            },
          };
        }
        const cur = base.branches[key] ?? EMPTY_BRANCH;
        const merged = cursor
          ? [
              ...cur.items,
              ...res.items.filter((n) => !cur.items.some((e) => e.externalId === n.externalId && e.kind === n.kind)),
            ]
          : res.items;
        return {
          ...base,
          unsupportedMsg: null,
          branches: {
            ...base.branches,
            [key]: { items: merged, nextCursor: res.nextCursor, loading: false, error: null, loaded: true },
          },
        };
      });
    },
    [scopeKey],
  );

  const applyBranchError = useCallback(
    (key: string, err: unknown) => {
      setTreeState((prev) => {
        const base =
          prev.key === scopeKey
            ? prev
            : { key: scopeKey, branches: {}, expanded: new Set<string>(), unsupportedMsg: null };
        const cur = base.branches[key] ?? EMPTY_BRANCH;
        return {
          ...base,
          branches: {
            ...base.branches,
            [key]: { ...cur, loading: false, error: errorMessage(err), loaded: true },
          },
        };
      });
    },
    [scopeKey],
  );

  const buildBody = useCallback(
    (parentId?: string, cursor?: string): KnowledgeSourceBrowseInput => ({
      type,
      config,
      ...(secrets && Object.keys(secrets).length > 0 ? { secrets } : {}),
      ...(connectionId ? { connectionId } : {}),
      ...(parentId ? { parentId } : {}),
      ...(cursor ? { cursor } : {}),
    }),
    [config, connectionId, secrets, type],
  );

  const fetchBranch = useCallback(
    async (parentId: string | undefined, cursor?: string, signal?: AbortSignal) => {
      const key = parentId ?? ROOT_KEY;
      setTreeState((prev) => {
        const base =
          prev.key === scopeKey
            ? prev
            : { key: scopeKey, branches: {}, expanded: new Set<string>(), unsupportedMsg: null };
        const cur = base.branches[key] ?? EMPTY_BRANCH;
        return { ...base, branches: { ...base.branches, [key]: { ...cur, loading: true, error: null } } };
      });
      try {
        const res = await rpc.knowledge.sources.browseResources(
          { params: { baseId }, body: buildBody(parentId, cursor) },
          signal ? { signal } : undefined,
        );
        if (!signal?.aborted) applyBranchSuccess(key, cursor, res);
      } catch (err) {
        if (!signal?.aborted) applyBranchError(key, err);
      }
    },
    [applyBranchError, applyBranchSuccess, baseId, buildBody, scopeKey],
  );

  useEffect(() => {
    const ac = new AbortController();
    abortRef.current = ac;
    rpc.knowledge.sources.browseResources({ params: { baseId }, body: buildBody() }, { signal: ac.signal }).then(
      (res) => {
        if (!ac.signal.aborted) applyBranchSuccess(ROOT_KEY, undefined, res);
      },
      (err: unknown) => {
        if (!ac.signal.aborted) applyBranchError(ROOT_KEY, err);
      },
    );
    return () => {
      ac.abort();
    };
  }, [applyBranchError, applyBranchSuccess, baseId, buildBody]);

  const handleToggleExpand = (item: KnowledgeSourceResourceItem) => {
    const isOpen = expanded.has(item.externalId);
    setTreeState((prev) => {
      const base =
        prev.key === scopeKey
          ? prev
          : { key: scopeKey, branches: {}, expanded: new Set<string>(), unsupportedMsg: null };
      const next = new Set(base.expanded);
      if (isOpen) next.delete(item.externalId);
      else next.add(item.externalId);
      return { ...base, expanded: next };
    });
    if (!isOpen) {
      const existing = branches[item.externalId];
      if (!existing?.loaded && !existing?.loading) {
        void fetchBranch(item.externalId, undefined, abortRef.current?.signal);
      }
    }
  };

  const q = filter.trim().toLowerCase();

  const matchingIds = useMemo(() => {
    if (!q) return null;
    const matched = new Set<string>();
    const check = (parentKey: string): boolean => {
      const branch = branches[parentKey];
      if (!branch) return false;
      let any = false;
      for (const item of branch.items) {
        const selfMatch = item.name.toLowerCase().includes(q) || item.externalId.toLowerCase().includes(q);
        const childMatch = item.hasChildren ? check(item.externalId) : false;
        if (selfMatch || childMatch) {
          matched.add(resourceKey(item.kind, item.externalId));
          any = true;
        }
      }
      return any;
    };
    check(ROOT_KEY);
    return matched;
  }, [branches, q]);

  const root = branches[ROOT_KEY] ?? { ...EMPTY_BRANCH, loading: true };

  const renderBranch = (parentKey: string, depth: number) => {
    const branch = branches[parentKey];
    if (!branch) return null;
    const visibleItems = matchingIds
      ? branch.items.filter((it) => matchingIds.has(resourceKey(it.kind, it.externalId)))
      : branch.items;

    return (
      <>
        {visibleItems.map((item) => {
          const rKey = resourceKey(item.kind, item.externalId);
          const checked = selectedKeys.has(rKey);
          const isOpen = expanded.has(item.externalId) || (q.length > 0 && Boolean(branches[item.externalId]?.loaded));
          const childBranch = branches[item.externalId];
          const url = safeExternalUrl(item.url);
          return (
            <div key={rKey}>
              <div
                style={{ '--tree-indent': `${8 + depth * 18}px` } as CSSProperties}
                className={cn(
                  'flex min-w-0 items-center gap-2 rounded-item py-1.5 pr-2 pl-(--tree-indent) text-xs transition-colors duration-150 ease-out-soft',
                  checked ? 'bg-selected/60 text-fg' : 'text-fg hover:bg-hover/60',
                )}
              >
                {item.hasChildren ? (
                  <button
                    type="button"
                    disabled={disabled}
                    aria-expanded={isOpen}
                    aria-label={isOpen ? `收起 ${item.name}` : `展开 ${item.name}`}
                    onClick={() => handleToggleExpand(item)}
                    className="flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground outline-none hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {childBranch?.loading ? (
                      <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                    ) : isOpen ? (
                      <ChevronDown className="size-3.5" aria-hidden="true" />
                    ) : (
                      <ChevronRight className="size-3.5" aria-hidden="true" />
                    )}
                  </button>
                ) : (
                  <span className="size-5 shrink-0" aria-hidden="true" />
                )}
                <Checkbox
                  checked={checked}
                  disabled={disabled}
                  aria-label={`选择 ${item.name}`}
                  onCheckedChange={(next) =>
                    onToggle(
                      { kind: item.kind as RangeKind, externalId: item.externalId, label: item.name },
                      Boolean(next),
                    )
                  }
                />
                <span className="min-w-0 flex-1 truncate font-medium text-fg" title={item.name}>
                  {item.name}
                </span>
                <span className="shrink-0 rounded-tag bg-sunken px-1.5 py-0.5 text-2xs text-muted-foreground">
                  {RANGE_META[item.kind as RangeKind]?.[0] ?? item.kind}
                </span>
                <span className="hidden max-w-32 shrink-0 truncate font-mono text-2xs text-muted-foreground sm:inline">
                  {item.externalId}
                </span>
                {url && (
                  <a
                    href={url}
                    target="_blank"
                    rel="noreferrer noopener"
                    aria-label={`在新窗口打开 ${item.name}`}
                    className="shrink-0 rounded-sm p-0.5 text-muted-foreground outline-none hover:text-fg focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <ExternalLink className="size-3" aria-hidden="true" />
                  </a>
                )}
              </div>
              {item.hasChildren && isOpen && (
                <div>
                  {childBranch?.error ? (
                    <div
                      style={{ '--tree-indent': `${28 + depth * 18}px` } as CSSProperties}
                      className="flex items-center gap-2 py-1 pl-(--tree-indent) text-2xs text-danger"
                    >
                      <span className="truncate">{childBranch.error}</span>
                      <Button type="button" variant="link" size="xs" onClick={() => void fetchBranch(item.externalId)}>
                        重试
                      </Button>
                    </div>
                  ) : childBranch?.loaded && childBranch.items.length === 0 ? (
                    <div
                      style={{ '--tree-indent': `${28 + depth * 18}px` } as CSSProperties}
                      className="py-1 pl-(--tree-indent) text-2xs text-muted-foreground"
                    >
                      空目录
                    </div>
                  ) : (
                    renderBranch(item.externalId, depth + 1)
                  )}
                </div>
              )}
            </div>
          );
        })}
        {branch.nextCursor && !q && (
          <div style={{ '--tree-indent': `${28 + depth * 18}px` } as CSSProperties} className="py-1 pl-(--tree-indent)">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={branch.loading || disabled}
              onClick={() =>
                void fetchBranch(parentKey === ROOT_KEY ? undefined : parentKey, branch.nextCursor ?? undefined)
              }
            >
              {branch.loading ? '加载中…' : '加载更多'}
            </Button>
          </div>
        )}
      </>
    );
  };

  if (unsupportedMsg) {
    return (
      <div className="flex flex-col items-start gap-2 rounded-item border border-line bg-sunken/50 p-3.5 text-xs">
        <span className="font-medium text-fg">当前无法使用远端目录浏览</span>
        <span className="text-muted-foreground">{unsupportedMsg}</span>
        {onSwitchToManual && (
          <Button type="button" variant="outline" size="sm" onClick={onSwitchToManual}>
            切换为手动填写 ID
          </Button>
        )}
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-2.5 rounded-item border border-line bg-surface p-3">
      <div className="flex flex-wrap items-center gap-2">
        <SearchInput
          label="筛选已加载的远端资源"
          placeholder="筛选已加载节点…"
          value={filter}
          onChange={setFilter}
          className="min-w-40 flex-1"
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={root.loading || disabled}
          aria-busy={root.loading}
          onClick={() => setRefreshSeq((n) => n + 1)}
        >
          <RefreshCw
            className={cn('size-3.5', root.loading && 'animate-spin')}
            data-icon="inline-start"
            aria-hidden="true"
          />
          刷新目录
        </Button>
      </div>

      <div className="max-h-64 min-h-28 overflow-y-auto overscroll-contain rounded-item border border-line bg-sunken/30 p-1.5">
        {root.loading && root.items.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            正在读取远端目录…
          </div>
        ) : root.error ? (
          <div className="flex flex-col items-center gap-2 px-3 py-6 text-center">
            <span className="text-xs text-danger">{root.error}</span>
            <span className="text-2xs text-muted-foreground">请确认第 1 步凭证与权限正确，或切换为手动填写 ID。</span>
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" variant="outline" size="xs" onClick={() => void fetchBranch(undefined)}>
                重试加载
              </Button>
              {onSwitchToManual && (
                <Button type="button" variant="ghost" size="xs" onClick={onSwitchToManual}>
                  手动填写 ID
                </Button>
              )}
            </div>
          </div>
        ) : root.loaded && root.items.length === 0 ? (
          <EmptyState
            variant="idle"
            scale="inline"
            icon={<FolderTree aria-hidden="true" />}
            title="未发现可读的远端资源"
            description="请检查凭证授权范围，或切换为手动填写 ID。"
          />
        ) : matchingIds && matchingIds.size === 0 ? (
          <EmptyState
            variant="filter"
            scale="inline"
            title="已加载节点中没有匹配项"
            action={
              <Button type="button" variant="outline" size="xs" onClick={() => setFilter('')}>
                清除筛选
              </Button>
            }
          />
        ) : (
          <div role="tree" aria-label="远端资源目录树" className="flex flex-col gap-0.5">
            {renderBranch(ROOT_KEY, 0)}
          </div>
        )}
      </div>
    </div>
  );
}
