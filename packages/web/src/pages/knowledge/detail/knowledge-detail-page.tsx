import { useQuery } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import {
  Activity,
  ArrowLeft,
  CirclePause,
  CirclePlay,
  Copy,
  Download,
  EllipsisVertical,
  FileText,
  Image,
  Info,
  Loader2,
  Settings,
  Trash2,
  Users,
} from 'lucide-react';
import { lazy, Suspense, useCallback, useRef, useState } from 'react';

import { ConfirmDialog } from '../../../components/confirm-dialog.js';
import { KBInfoPopover, KBSwitcherDropdown } from '../../../components/knowledge/kb-header-widgets.js';
import { type KnowledgeCaps, toastMut } from '../../../components/knowledge/knowledge-common.js';
import type { KnowledgeSettingsSection } from '../../../components/knowledge/knowledge-settings.js';
import { Page, PageBody, PageHeader, PageTopbar } from '../../../components/page.js';
import { ErrorState, LoadingState } from '../../../components/states.js';
import { StatusBadge } from '../../../components/status-badge.js';
import { Button, buttonVariants } from '../../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../../components/ui/dropdown-menu.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../../components/ui/tabs.js';
import { SegmentedToggle } from '../../../components/view-toggle.js';
import { can } from '../../../lib/access.js';
import { downloadBlob } from '../../../lib/browser-files.js';
import { type KnowledgePrimaryTab, knowledgePrimaryTabs } from '../../../lib/detail-tabs.js';
import { useTriggerFocus } from '../../../lib/dialog-guard.js';
import {
  meQuery,
  useAgents,
  useDeleteKnowledgeBase,
  useExportKnowledgeBase,
  useKnowledgeBase,
  useKnowledgeJobs,
  useUpdateKnowledgeBase,
} from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';
import type { knowledgeDetailSearchSchema } from '../../../routes/-search.js';
import { DocumentsTab } from './documents-tab.js';

const LazyFaqTab = lazy(() =>
  import('../../../components/knowledge/knowledge-faq.js').then((m) => ({ default: m.FaqTab })),
);
const LazyWikiTab = lazy(() =>
  import('../../../components/knowledge/knowledge-wiki.js').then((m) => ({ default: m.WikiTab })),
);
const LazySearchTab = lazy(() =>
  import('../../../components/knowledge/knowledge-search.js').then((m) => ({ default: m.SearchTab })),
);
const LazyImagesTab = lazy(() =>
  import('../../../components/knowledge/knowledge-overview.js').then((m) => ({ default: m.ImagesTab })),
);
const LazyKBJobsDrawer = lazy(() =>
  import('../../../components/knowledge/kb-jobs-drawer.js').then((m) => ({ default: m.KBJobsDrawer })),
);
const LazyKnowledgeMembersDialog = lazy(() =>
  import('../../../components/knowledge/knowledge-members-dialog.js').then((m) => ({
    default: m.KnowledgeMembersDialog,
  })),
);
const LazyDuplicateBaseDialog = lazy(() =>
  import('../../../components/knowledge/knowledge-settings.js').then((m) => ({ default: m.DuplicateBaseDialog })),
);
const LazyKnowledgeSettingsDialog = lazy(() =>
  import('../../../components/knowledge/knowledge-settings.js').then((m) => ({ default: m.KnowledgeSettingsDialog })),
);

type DetailSearch = ReturnType<(typeof knowledgeDetailSearchSchema)['parse']>;
type Overlay =
  | null
  | { kind: 'info' | 'jobs' | 'members' | 'duplicate' | 'delete' }
  | { kind: 'settings'; section: KnowledgeSettingsSection };

const DOC_SUBVIEWS = [
  { value: 'documents', label: '文档', icon: FileText },
  { value: 'images', label: '图片', icon: Image },
] as const;

export function KnowledgeDetailPage() {
  const { baseId } = useParams({ from: '/_shell/knowledge/$baseId' });
  const search = useSearch({ from: '/_shell/knowledge/$baseId' });
  const location = useLocation();
  const navigate = useNavigate();

  const base = useKnowledgeBase(baseId);
  const jobs = useKnowledgeJobs(baseId);
  const me = useQuery(meQuery);
  const agents = useAgents();
  const update = useUpdateKnowledgeBase();
  const remove = useDeleteKnowledgeBase();
  const exporter = useExportKnowledgeBase();

  const caps: KnowledgeCaps = {
    content: can(me.data, 'knowledge.content.manage'),
    sources: can(me.data, 'knowledge.sources.manage'),
    execute: can(me.data, 'knowledge.execute'),
    publish: can(me.data, 'knowledge.publish'),
    update: can(me.data, 'knowledge.update'),
    import: can(me.data, 'knowledge.import'),
    export: can(me.data, 'knowledge.export'),
  };
  const canCreate = can(me.data, 'knowledge.create');
  const canDelete = can(me.data, 'knowledge.delete');
  const canReadAgents = can(me.data, 'agents.read');
  const canReadGrants = can(me.data, 'governance.read');
  const canManageGrants = can(me.data, 'governance.manage');

  const [overlay, setOverlay] = useState<Overlay>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const modalFocus = useTriggerFocus(moreRef);

  const activeTab: KnowledgePrimaryTab =
    search.panel === 'faqs'
      ? 'faqs'
      : search.panel === 'wiki'
        ? 'wiki'
        : search.panel === 'search' || search.panel === 'evaluations'
          ? 'search'
          : 'documents';

  const infoOpen = overlay?.kind === 'info' || search.panel === 'overview';
  const focusExpertUsage = infoOpen && location.hash.replace(/^#/, '') === 'knowledge-expert-usage';
  const jobsOpen = overlay?.kind === 'jobs' || search.panel === 'jobs';
  const [jobsVisited, setJobsVisited] = useState(jobsOpen);
  if (jobsOpen && !jobsVisited) setJobsVisited(true);
  const settingsOpen = overlay?.kind === 'settings' || search.panel === 'sources';
  const settingsSection: KnowledgeSettingsSection =
    overlay?.kind === 'settings' ? overlay.section : search.panel === 'sources' ? 'sources' : 'basic';

  const liveActiveJobs = (jobs.data ?? []).filter((j) => j.status === 'queued' || j.status === 'running').length;
  const activeJobCount = Math.max(base.data?.activeJobCount ?? 0, liveActiveJobs);

  const go = (patch: Partial<DetailSearch>, replace = false, hash = '') => {
    const next = Object.fromEntries(
      Object.entries({ ...search, ...patch }).filter(([, v]) => v !== undefined),
    ) as DetailSearch;
    return navigate({ to: '/knowledge/$baseId', params: { baseId }, search: next, replace, hash });
  };

  const clearExpertUsageHash = useCallback(() => {
    void navigate({
      to: '/knowledge/$baseId',
      params: { baseId },
      search: true,
      replace: true,
      hash: '',
    });
  }, [navigate, baseId]);

  const closeInfo = () => {
    setOverlay(null);
    if (search.panel === 'overview') void go({ panel: undefined }, true);
  };
  const closeJobs = () => {
    setOverlay(null);
    if (search.panel === 'jobs') void go({ panel: undefined, document: undefined }, true);
  };
  const closeSettings = () => {
    setOverlay(null);
    if (search.panel === 'sources') void go({ panel: undefined, source: undefined }, true);
  };

  const openDoc = (document: string) => {
    setOverlay(null);
    void go({ panel: 'documents', source: undefined, folder: undefined, document }, true);
  };

  const b = base.data;
  const isActive = b?.status === 'active';
  const bound = b ? (agents.data?.filter((a) => (a.serverIds ?? []).includes(b.serverId)) ?? []) : [];
  const hasSecondaryActions = Boolean(caps.export || canCreate || caps.update);

  return (
    <Tabs
      key={baseId}
      value={activeTab}
      onValueChange={(next, details) => {
        details.cancel();
        if (next === activeTab && search.panel !== 'images' && search.panel !== 'evaluations') return;
        void go(
          {
            panel: next === 'documents' ? undefined : next,
            document: undefined,
            ...(activeTab === 'search' || next === 'search' ? { q: undefined } : {}),
          },
          true,
        );
      }}
      className="h-full min-h-0"
    >
      <Page>
        <PageTopbar>
          <PageHeader
            title={b?.name ?? '知识库'}
            className="min-w-0"
            leading={
              <Link
                to="/knowledge"
                aria-label="返回知识库列表"
                className={buttonVariants({ variant: 'outline', size: 'icon' })}
              >
                <ArrowLeft />
              </Link>
            }
            eyebrow={
              b ? (
                <div className="flex items-center gap-1.5">
                  <KBSwitcherDropdown
                    currentBase={b}
                    onSelectBase={(nextId) => {
                      setOverlay(null);
                      void navigate({ to: '/knowledge/$baseId', params: { baseId: nextId }, search: {} });
                    }}
                  />
                  <StatusBadge tone={isActive ? 'success' : 'outline'}>{isActive ? '启用' : '已停用'}</StatusBadge>
                </div>
              ) : undefined
            }
            actions={
              b ? (
                <>
                  {activeJobCount > 0 && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={(e) => {
                        modalFocus.capture(e.currentTarget);
                        setOverlay({ kind: 'jobs' });
                      }}
                    >
                      <Loader2 data-icon="inline-start" className="animate-spin" aria-hidden="true" />
                      处理中 {activeJobCount}
                    </Button>
                  )}
                  {canReadGrants && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={(e) => {
                        modalFocus.capture(e.currentTarget);
                        setOverlay({ kind: 'members' });
                      }}
                    >
                      <Users data-icon="inline-start" aria-hidden="true" /> 共享
                    </Button>
                  )}
                  {(caps.update || caps.sources) && (
                    <Button
                      size="sm"
                      onClick={(e) => {
                        modalFocus.capture(e.currentTarget);
                        setOverlay({ kind: 'settings', section: caps.update ? 'basic' : 'sources' });
                      }}
                    >
                      <Settings data-icon="inline-start" aria-hidden="true" /> 设置
                    </Button>
                  )}
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <Button ref={moreRef} variant="ghost" size="icon-sm" aria-label="更多操作">
                          <EllipsisVertical aria-hidden="true" />
                        </Button>
                      }
                    />
                    <DropdownMenuContent align="end" sideOffset={4} className="w-44">
                      <DropdownMenuItem
                        onSelect={() => {
                          modalFocus.capture(moreRef.current);
                          setOverlay({ kind: 'info' });
                        }}
                      >
                        <Info aria-hidden="true" /> 信息
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onSelect={() => {
                          modalFocus.capture(moreRef.current);
                          setOverlay({ kind: 'jobs' });
                        }}
                      >
                        <Activity aria-hidden="true" /> 任务
                      </DropdownMenuItem>
                      {hasSecondaryActions && <DropdownMenuSeparator />}
                      {caps.export && (
                        <DropdownMenuItem
                          disabled={exporter.isPending}
                          onSelect={() =>
                            exporter.mutate(b.id, {
                              onSuccess: (blob) => {
                                downloadBlob(blob, `${b.slug}.zip`);
                                toastSuccess(`已导出「${b.name}」`);
                              },
                              onError: toastError,
                            })
                          }
                        >
                          <Download aria-hidden="true" /> 导出知识包
                        </DropdownMenuItem>
                      )}
                      {canCreate && (
                        <DropdownMenuItem
                          onSelect={() => {
                            modalFocus.capture(moreRef.current);
                            setOverlay({ kind: 'duplicate' });
                          }}
                        >
                          <Copy aria-hidden="true" /> 复制知识库
                        </DropdownMenuItem>
                      )}
                      {caps.update && (
                        <DropdownMenuItem
                          onSelect={() =>
                            update.mutate(
                              { baseId: b.id, patch: { status: isActive ? 'disabled' : 'active' } },
                              toastMut(isActive ? '知识库已停用' : '知识库已启用'),
                            )
                          }
                        >
                          {isActive ? (
                            <>
                              <CirclePause aria-hidden="true" /> 停用知识库
                            </>
                          ) : (
                            <>
                              <CirclePlay aria-hidden="true" /> 启用知识库
                            </>
                          )}
                        </DropdownMenuItem>
                      )}
                      {canDelete && (
                        <>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            variant="destructive"
                            onSelect={() => {
                              modalFocus.capture(moreRef.current);
                              setOverlay({ kind: 'delete' });
                            }}
                          >
                            <Trash2 aria-hidden="true" /> 删除知识库
                          </DropdownMenuItem>
                        </>
                      )}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </>
              ) : undefined
            }
          />
          {b && (
            <div className="flex flex-wrap items-end justify-between gap-3 border-b border-line">
              <TabsList variant="line" aria-label="知识库工作区" className="-mb-px">
                {knowledgePrimaryTabs.map((t) => (
                  <TabsTrigger key={t.id} value={t.id}>
                    {t.label}
                  </TabsTrigger>
                ))}
              </TabsList>
              {activeTab === 'documents' && (
                <div className="pb-1.5">
                  <SegmentedToggle
                    label="切换文档与图片视图"
                    value={search.panel === 'images' ? 'images' : 'documents'}
                    options={DOC_SUBVIEWS}
                    onChange={(v) =>
                      void go({ panel: v === 'documents' ? undefined : 'images', document: undefined }, true)
                    }
                  />
                </div>
              )}
            </div>
          )}
        </PageTopbar>

        <PageBody>
          {base.isPending ? (
            <LoadingState rows={2} />
          ) : base.isError && !b ? (
            <ErrorState error={base.error} onRetry={() => void base.refetch()} />
          ) : b ? (
            <>
              {base.isError && (
                <ErrorState title="知识库信息没有刷新成功" error={base.error} onRetry={() => void base.refetch()} />
              )}
              <TabsContent value="documents">
                {search.panel === 'images' ? (
                  <Suspense fallback={<LoadingState rows={4} />}>
                    <LazyImagesTab
                      baseId={baseId}
                      base={b}
                      canManage={caps.content}
                      canExecute={caps.execute}
                      onOpenDocument={openDoc}
                    />
                  </Suspense>
                ) : (
                  <DocumentsTab
                    baseId={baseId}
                    baseName={b.name}
                    baseSlug={b.slug}
                    caps={caps}
                    asrEnabled={b.asrProfileId != null}
                    folderId={search.folder}
                    onFolderChange={(folder) => go({ folder }, true)}
                    documentId={search.document}
                    onDocumentChange={(document) => go({ document }, true)}
                    query={search.q ?? ''}
                    status={search.status ?? 'all'}
                    tag={search.tag ?? 'all'}
                    sort={search.sort}
                    onSearchChange={(p, r = true) => go(p, r)}
                    onViewJobs={(document) => {
                      void go({ panel: 'jobs', document }, true);
                    }}
                  />
                )}
              </TabsContent>
              <TabsContent value="faqs">
                <Suspense fallback={<LoadingState rows={4} />}>
                  <LazyFaqTab baseId={baseId} caps={caps} />
                </Suspense>
              </TabsContent>
              <TabsContent value="wiki">
                <Suspense fallback={<LoadingState rows={4} />}>
                  <LazyWikiTab baseId={baseId} caps={caps} pageId={search.page} onSelect={(page) => go({ page })} />
                </Suspense>
              </TabsContent>
              <TabsContent value="search">
                <Suspense fallback={<LoadingState rows={4} />}>
                  <LazySearchTab
                    baseId={baseId}
                    base={b}
                    canExecute={caps.execute}
                    canUpdate={caps.update}
                    state={search}
                    onChange={(p, r) => go(p, r)}
                    onOpenDocument={openDoc}
                    onOpenEvaluations={() => void go({ panel: 'evaluations', q: undefined }, true)}
                  />
                </Suspense>
              </TabsContent>
            </>
          ) : null}
        </PageBody>

        {b && (
          <>
            <KBInfoPopover
              base={b}
              open={infoOpen}
              onOpenChange={(open) => {
                if (!open) closeInfo();
              }}
              focusExpertUsage={focusExpertUsage}
              onExpertUsageFocused={clearExpertUsageHash}
              canCreate={canCreate}
              canUpload={caps.content}
              canReadAgents={canReadAgents}
              canExecute={caps.execute}
              canUpdate={caps.update}
              onOpenJobs={() => {
                if (search.panel === 'overview') void go({ panel: 'jobs', document: undefined }, true);
                else setOverlay({ kind: 'jobs' });
              }}
              onOpenDocuments={() => {
                setOverlay(null);
                void go({ panel: undefined }, true);
              }}
              onSearchQuestion={(q) => {
                setOverlay(null);
                void go({ panel: 'search', q });
              }}
              onDuplicated={(id) => {
                setOverlay(null);
                void navigate({ to: '/knowledge/$baseId', params: { baseId: id }, search: {} });
              }}
              finalFocus={modalFocus.finalFocus}
            />

            {(jobsOpen || jobsVisited) && (
              <Suspense fallback={null}>
                <LazyKBJobsDrawer
                  baseId={baseId}
                  open={jobsOpen}
                  onOpenChange={(open) => {
                    if (!open) closeJobs();
                  }}
                  canExecute={caps.execute}
                  canUpload={caps.content}
                  documentId={search.panel === 'jobs' ? search.document : undefined}
                  onClearDocument={() => void go({ document: undefined }, true)}
                  onGoDocuments={() => {
                    setOverlay(null);
                    void go({ panel: undefined, document: undefined }, true);
                  }}
                  onOpenDocument={openDoc}
                  onOpenSource={(source) => {
                    setOverlay({ kind: 'settings', section: 'sources' });
                    void go({ panel: 'sources', source, document: undefined }, true);
                  }}
                  finalFocus={modalFocus.finalFocus}
                />
              </Suspense>
            )}

            {settingsOpen && (
              <Suspense fallback={null}>
                <LazyKnowledgeSettingsDialog
                  key={`${b.id}:${settingsSection}`}
                  base={b}
                  caps={caps}
                  initialSection={settingsSection}
                  sourceId={search.source}
                  onSelectSource={(source) => void go({ source }, true)}
                  onOpenDocument={openDoc}
                  finalFocus={modalFocus.finalFocus}
                  onClose={closeSettings}
                />
              </Suspense>
            )}

            {overlay?.kind === 'members' && (
              <Suspense fallback={null}>
                <LazyKnowledgeMembersDialog
                  baseId={b.id}
                  baseName={b.name}
                  canManage={canManageGrants}
                  finalFocus={modalFocus.finalFocus}
                  onClose={() => setOverlay(null)}
                />
              </Suspense>
            )}

            {overlay?.kind === 'duplicate' && (
              <Suspense fallback={null}>
                <LazyDuplicateBaseDialog
                  base={b}
                  finalFocus={modalFocus.finalFocus}
                  onClose={() => setOverlay(null)}
                  onDuplicated={(id) => {
                    setOverlay(null);
                    void navigate({ to: '/knowledge/$baseId', params: { baseId: id }, search: {} });
                  }}
                />
              </Suspense>
            )}

            {overlay?.kind === 'delete' && (
              <ConfirmDialog
                open
                title="删除知识库"
                description={
                  bound.length
                    ? `将删除「${b.name}」的全部文档、Wiki 与索引，并解除与 ${bound.map((a) => a.name).join('、')} 的绑定。此操作不可撤销。`
                    : `将删除「${b.name}」的全部文档、Wiki 与索引。此操作不可撤销。`
                }
                confirmLabel="删除"
                finalFocus={modalFocus.finalFocus}
                onClose={() => setOverlay(null)}
                onConfirm={async () => {
                  await remove.mutateAsync(b.id);
                  toastSuccess('知识库已删除');
                  void navigate({ to: '/knowledge' });
                }}
              />
            )}
          </>
        )}
      </Page>
    </Tabs>
  );
}
