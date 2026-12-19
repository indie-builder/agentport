import type { Agent, AgentInput, AgentPatch, AgentSummary, PermissionId } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { useShortcut } from '@ui-sdk/react/shortcuts';
import { History } from 'lucide-react';
import { type RefObject, useEffect, useRef, useState } from 'react';
import { type Path, type PathValue, useWatch } from 'react-hook-form';

import { AgentOverview } from '../../components/agent/agent-overview.js';
import { MemoryPanel } from '../../components/memory/memory-panel.js';
import { PageBody } from '../../components/page.js';
import { Button } from '../../components/ui/button.js';
import { can, hasAnyGrant } from '../../lib/access.js';
import { api, ApiError } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { type AgentInstruction, agentSections, agentTabs, type MemoryView } from '../../lib/detail-tabs.js';
import { applyProblemToForm, useFormBlocker } from '../../lib/form.js';
import * as Q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useOptimisticValue } from '../../lib/use-optimistic-value.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { AgentConfigSection } from './agent-config-sections.js';
import { AgentEditorOverlays, type EditorOverlay } from './agent-editor-overlays.js';
import { AgentEditorToolbar } from './agent-editor-toolbar.js';
import { AgentInstructions } from './agent-panels.js';
import { AgentPublishCard } from './agent-publish-card.js';
import { WorkspaceFilesBrowser } from './agent-workspace-preview.js';
import { LiveTrialDrawer } from './live-trial-drawer.js';
import * as Sh from './shared.js';

export function AgentEditor(p: {
  agentId: string;
  summary: Pick<AgentSummary, 'name' | 'slug' | 'description' | 'enabled' | 'parentId'> & {
    updatedAt?: string | undefined;
  };
  full: Agent | null;
  permissions: readonly PermissionId[];
  canViewRuns?: boolean;
  externalPending?: boolean;
  onPendingChange: (pending: boolean) => void;
  onDeleteRequest: () => void;
  settleNavigationRef: RefObject<(() => void) | null>;
}) {
  const { agentId, summary, full, permissions, onPendingChange, settleNavigationRef } = p;
  const allow = (id: PermissionId) => hasAnyGrant(permissions, id);
  const availableTabs = agentTabs.filter(
    (i) => (full !== null || i.id !== 'config') && Sh.canOpenTab(i.id, permissions),
  );
  const me = useQuery(Q.meQuery);
  const navigate = useNavigate({ from: '/agents/$agentId' });
  const search = useSearch({ from: '/_shell/agents/$agentId' });
  const permittedTab = (v: unknown): Sh.TabId => {
    const req = Sh.normalizeTab(v);
    return availableTabs.some((i) => i.id === req) ? (req as Sh.TabId) : (availableTabs[0]?.id ?? 'overview');
  };
  const tab = permittedTab(search.tab);
  const update = Q.useUpdateAgent();
  const publish = Q.usePublishAgent();
  const offline = Q.useOfflineAgent();

  const baselineRef = useRef(full);
  const [conflictVersion, setConflictVersion] = useState<string | null>(null);
  const [overlay, setOverlay] = useState<EditorOverlay>(null);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  const [rollingBack, setRollingBack] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [trialOpen, setTrialOpen] = useState(false);
  const [publishNote, setPublishNote] = useState('');
  const [childDirty, setChildDirty] = useState(false);
  const [childPending, setChildPending] = useState(false);
  const dupTriggerRef = useRef<HTMLButtonElement>(null);

  const isSubAgent = (full?.parentId ?? summary.parentId ?? null) !== null;
  const instruction = Sh.activeInstruction(search.instruction, permissions, isSubAgent);
  const [activeSection, commitSection, resetSection] = useOptimisticValue<Sh.SectionId>(search.section ?? 'identity');

  const navigateSearch = (next: {
    tab?: Sh.TabId | undefined;
    instruction?: AgentInstruction | undefined;
    section?: Sh.SectionId | undefined;
    view?: MemoryView | undefined;
    file?: string | undefined;
    usageDays?: 7 | 30 | 90 | undefined;
  }) => navigate({ to: '/agents/$agentId', params: { agentId }, search: (c) => ({ ...c, ...next }), replace: true });

  const [optimisticTab, commitTab, resetTab] = useOptimisticValue(tab);
  const setTab = (next: Sh.TabId) => commitTab(next, () => navigateSearch({ tab: next }));

  const rhf = useZodForm(Sh.agentFormSchema, {
    defaultValues: Sh.draftFromInput(full ? Sh.toInput(full) : Sh.emptyInput),
  });
  const { control, reset } = rhf;
  const enabledVal = useWatch({ control, name: 'enabled' });
  const dirty = Boolean(full) && rhf.formState.isDirty;
  const conflict = conflictVersion !== null && (dirty || conflictVersion === full?.updatedAt);
  const pending =
    update.isPending ||
    reloading ||
    rollingBack ||
    Boolean(p.externalPending) ||
    publish.isPending ||
    offline.isPending;

  useEffect(() => {
    const cur = baselineRef.current;
    if (!full || dirty || pending || (cur?.id === full.id && cur.updatedAt === full.updatedAt)) return;
    baselineRef.current = full;
    reset(Sh.draftFromInput(Sh.toInput(full)));
  }, [full, dirty, pending, reset]);

  const guarded = dirty || childDirty;
  const locked = pending || childPending;
  const set = <K extends keyof Sh.AgentDraft>(key: K, value: Sh.AgentDraft[K]) => {
    rhf.setValue(key as Path<Sh.AgentDraft>, value as PathValue<Sh.AgentDraft, Path<Sh.AgentDraft>>, {
      shouldDirty: true,
    });
    rhf.clearErrors(key);
  };
  const loadDraft = (next: Agent) => {
    baselineRef.current = next;
    rhf.reset(Sh.draftFromInput(Sh.toInput(next)));
    setConflictVersion(null);
  };

  const confirmedSwitch = useRef<{ instruction?: AgentInstruction | undefined; view?: MemoryView | undefined } | null>(
    null,
  );
  const blocker = useFormBlocker(guarded, locked, {
    allowNavigation: ({ current, next }) => {
      if (current.pathname !== next.pathname) return false;
      if (
        permittedTab('tab' in current.search ? current.search.tab : undefined) ===
        permittedTab('tab' in next.search ? next.search.tab : undefined)
      ) {
        const ci = 'instruction' in current.search ? current.search.instruction : undefined;
        const ni = 'instruction' in next.search ? next.search.instruction : undefined;
        const cv = 'view' in current.search ? current.search.view : undefined;
        const nv = 'view' in next.search ? next.search.view : undefined;
        if (
          (ci === ni && cv === nv) ||
          (confirmedSwitch.current?.instruction === ni && confirmedSwitch.current?.view === nv)
        )
          return true;
      }
      return full !== null && !(childDirty || locked);
    },
  });
  const prevChildView = useRef({ instruction, view: search.view });
  useEffect(() => {
    if (prevChildView.current.instruction !== instruction || prevChildView.current.view !== search.view) {
      prevChildView.current = { instruction, view: search.view };
      confirmedSwitch.current = null;
    }
  }, [instruction, search.view]);
  useEffect(() => {
    settleNavigationRef.current = () => blocker.reset?.();
  }, [blocker, settleNavigationRef]);
  useEffect(() => {
    if (blocker.status === 'blocked') {
      resetTab();
      resetSection();
    }
  }, [blocker.status, resetTab, resetSection]);
  useEffect(() => {
    onPendingChange(locked);
    return () => onPendingChange(false);
  }, [locked, onPendingChange]);
  useEffect(() => {
    if (tab === 'files') document.getElementById('agent-files-detail')?.scrollIntoView({ block: 'start' });
  }, [tab]);

  const focusSection = (section: Sh.SectionId, fieldName?: string) => {
    if (tab !== 'config' || activeSection !== section) {
      commitSection(section, () => navigateSearch({ ...(tab !== 'config' ? { tab: 'config' } : {}), section }));
    }
    requestAnimationFrame(() => {
      const target = fieldName
        ? document.querySelector<HTMLElement>(`[name="${fieldName}"]`)
        : (document.getElementById(`agent-${section}`)?.querySelector<HTMLElement>('[aria-invalid="true"]') ??
          document.getElementById(`agent-${section}`));
      target?.scrollIntoView({ block: fieldName ? 'center' : 'start' });
      if (fieldName) target?.focus();
    });
  };

  const dirtyKeys = Object.keys(rhf.formState.dirtyFields) as Array<keyof Sh.AgentDraft>;
  const canSave =
    (allow('agents.config.update') || allow('agents.enable') || allow('agents.bindings.manage')) &&
    !(dirtyKeys.some((k) => Sh.configKeys.includes(k)) && !allow('agents.config.update')) &&
    !(dirtyKeys.some((k) => Sh.bindingKeys.includes(k)) && !allow('agents.bindings.manage')) &&
    !(dirtyKeys.includes('enabled') && !allow('agents.enable'));

  const saveDraftAsync = (opts?: { silent?: boolean }): Promise<Agent | null> =>
    new Promise((resolve) => {
      void rhf.handleSubmit(
        async (draft) => {
          const cur = baselineRef.current;
          if (pending || !canSave || !cur) return resolve(null);
          const parsed = Sh.inputFromDraft(draft);
          const input: AgentPatch = {};
          for (const k of dirtyKeys) {
            if (k === 'effort') input.effort = parsed.effort ?? null;
            else (input as Record<keyof AgentPatch, unknown>)[k] = parsed[k];
          }
          if (!allow('agents.config.update')) for (const k of Sh.configKeys) delete input[k as keyof AgentPatch];
          if (!allow('agents.bindings.manage')) for (const k of Sh.bindingKeys) delete input[k as keyof AgentPatch];
          if (!allow('agents.enable')) delete input.enabled;
          try {
            const saved = await update.mutateAsync({ id: cur.id, input, expectedUpdatedAt: cur.updatedAt });
            if (saved.kind === 'detail') {
              loadDraft(saved.agent);
              if (!opts?.silent) toastSuccess('草稿已保存');
              resolve(saved.agent);
              return;
            }
            if (!opts?.silent) toastSuccess('草稿已保存');
            resolve(cur);
          } catch (e) {
            applyProblemToForm(rhf, e);
            if (e instanceof ApiError && e.status === 409) {
              setConflictVersion(cur.updatedAt);
              toastError(new Error('配置已被修改；当前草稿已保留，请加载最新配置后重新编辑。'));
            } else toastError(e);
            resolve(null);
          }
        },
        (invalid) => {
          const sec = (Object.keys(invalid) as Array<keyof AgentInput>).map((k) => Sh.errorSections[k]).find(Boolean);
          if (sec) focusSection(sec);
          resolve(null);
        },
      )();
    });

  const save = () => {
    void saveDraftAsync();
  };

  useShortcut(
    full && tab === 'config' ? 'mod+s' : null,
    () => {
      if (dirty && !pending && canSave && !rhf.formState.errors.allowedTools) void saveDraftAsync();
    },
    { description: '保存当前专家草稿', allowInInput: true },
  );

  const preparePublish = async () => {
    if (pending || childDirty) return;
    if (dirty) {
      if (!canSave || rhf.formState.errors.allowedTools) return;
      const saved = await saveDraftAsync({ silent: true });
      if (!saved) return;
    }
    setPublishNote('');
    setOverlay('publish');
  };

  if (availableTabs.length === 0) return null;

  const changeTab = (next: Sh.TabId, d?: { cancel: () => void }) =>
    next === optimisticTab || locked ? d?.cancel() : setTab(next);
  const closeOverlay = (busy = pending) => {
    if (!busy) {
      setOverlay(null);
      setReloadError(null);
    }
  };
  const runOverlayMut = async (
    busy: boolean,
    fn: () => Promise<{ kind: 'detail'; agent: Agent } | { kind: string }>,
    msg: (a?: Agent) => string,
  ) => {
    if (busy) return;
    const saved = await fn();
    const next = saved.kind === 'detail' && 'agent' in saved ? saved.agent : undefined;
    if (next) loadDraft(next);
    toastSuccess(msg(next));
    setOverlay(null);
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-5">
      {conflict && (
        <div role="alert" className="flex flex-wrap items-center gap-2 py-2 text-sm">
          <p>配置已被修改，当前草稿已保留。加载最新配置会放弃此草稿。</p>
          <Button
            variant="outline"
            size="sm"
            disabled={pending}
            onClick={() => {
              setOverlay('reload');
              setReloadError(null);
            }}
          >
            加载最新配置
          </Button>
        </div>
      )}

      <AgentEditorToolbar
        full={full}
        tab={tab}
        optimisticTab={optimisticTab}
        availableTabs={availableTabs}
        locked={locked}
        pending={pending}
        dirty={dirty}
        childDirty={childDirty}
        guarded={guarded}
        canSave={canSave}
        allowedInvalid={Boolean(rhf.formState.errors.allowedTools)}
        enabledVal={enabledVal}
        exporting={exporting}
        trialOpen={trialOpen}
        dupTriggerRef={dupTriggerRef}
        allow={allow}
        onTabChange={changeTab}
        onToggleEnabled={(v) => set('enabled', v)}
        onFocusAllowedTools={() => focusSection('permissions', 'allowedTools')}
        onCancelChanges={() => setOverlay('cancel')}
        onSave={save}
        onToggleTrial={() => setTrialOpen((v) => !v)}
        onOpenOverlay={setOverlay}
        onPreparePublish={() => void preparePublish()}
        onExportChange={setExporting}
        onDeleteRequest={p.onDeleteRequest}
      />

      <PageBody className="-mx-4 gap-5 px-4 pt-2">
        {tab === 'overview' && (
          <>
            <AgentOverview
              agentId={agentId}
              agent={summary}
              config={full}
              permissions={permissions}
              canReadKnowledge={can(me.data, 'knowledge.read')}
              canReadGovernance={can(me.data, 'governance.read')}
              canManageGovernance={can(me.data, 'governance.manage')}
              canViewRuns={Boolean(p.canViewRuns)}
              usageDays={search.usageDays ?? 30}
              onNavigate={navigateSearch}
            />
            {!isSubAgent && (
              <AgentPublishCard
                agentId={agentId}
                agentSlug={full?.slug ?? summary.slug ?? agentId}
                canReadIntegrations={can(me.data, 'integrations.read')}
              />
            )}
          </>
        )}
        {full && tab === 'config' && (
          <div className="flex min-w-0 flex-col items-start gap-5 xl:flex-row">
            <div className="grid min-w-0 flex-1 items-start gap-5 md:grid-cols-[200px_minmax(0,1fr)]">
              <nav aria-label="配置分区" className="min-w-0">
                <ul className="flex flex-wrap gap-1 md:-mx-2 md:flex-col md:flex-nowrap md:gap-0.5">
                  {agentSections.map((i) => (
                    <li key={i.id} className="min-w-0">
                      <ButtonPrimitive
                        aria-current={activeSection === i.id ? 'true' : undefined}
                        onClick={() => focusSection(i.id)}
                        className={cn(
                          'flex w-full items-center rounded-icon px-2 py-1.5 text-sm transition-colors duration-150 ease-out-soft md:text-left',
                          activeSection === i.id
                            ? 'bg-selected font-medium text-selected-foreground'
                            : 'text-muted-foreground hover:bg-hover',
                        )}
                      >
                        {i.label}
                      </ButtonPrimitive>
                    </li>
                  ))}
                </ul>
              </nav>
              <div className="min-w-0">
                <form
                  noValidate
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (dirty && !pending) save();
                  }}
                >
                  <div className="cds-card-surface rounded-card bg-surface px-6 py-5">
                    <AgentConfigSection
                      section={activeSection}
                      full={full}
                      isSubAgent={isSubAgent}
                      control={control}
                      getValues={() => rhf.getValues() as Sh.AgentDraft}
                      set={set}
                      configDisabled={pending || !allow('agents.config.update')}
                      bindingsDisabled={pending || !allow('agents.bindings.manage')}
                      canManageBindings={allow('agents.bindings.manage')}
                    />
                  </div>
                </form>
              </div>
            </div>
            {trialOpen && (
              <LiveTrialDrawer
                agentId={full.id}
                dirty={dirty}
                canSave={canSave}
                allowedInvalid={Boolean(rhf.formState.errors.allowedTools)}
                disabled={pending}
                onSaveDraftBeforeTrial={async () => (await saveDraftAsync({ silent: true })) !== null}
                onClose={() => setTrialOpen(false)}
              />
            )}
          </div>
        )}
        {tab === 'files' && (
          <WorkspaceFilesBrowser
            id="agent-files-detail"
            agentId={agentId}
            activeFile={search.file}
            onFileChange={(file) => navigateSearch({ file })}
            dirty={dirty}
            headerAction={
              full && allow('agents.versions.read') ? (
                <Button variant="outline" size="sm" disabled={pending} onClick={() => setOverlay('history')}>
                  <History data-icon="inline-start" /> 版本历史
                </Button>
              ) : null
            }
          />
        )}
        {tab === 'memory' && (
          <div className="min-w-0 cds-card-surface rounded-card bg-surface px-6 py-5">
            <MemoryPanel
              agentId={agentId}
              canWrite={allow('agents.memory.write')}
              view={search.view ?? 'overview'}
              onViewChange={(view) => {
                confirmedSwitch.current = { instruction: search.instruction, view };
                void navigateSearch({ view });
              }}
              onDirtyChange={setChildDirty}
              onPendingChange={setChildPending}
            />
          </div>
        )}
        {tab === 'instructions' && instruction && (
          <AgentInstructions
            agentId={agentId}
            permissions={permissions}
            instruction={instruction}
            isSubAgent={isSubAgent}
            onInstructionChange={(next) => {
              confirmedSwitch.current = { instruction: next, view: search.view };
              void navigateSearch({ instruction: next });
            }}
            onDirtyChange={setChildDirty}
            onPendingChange={setChildPending}
          />
        )}
      </PageBody>

      <AgentEditorOverlays
        full={full}
        overlay={overlay}
        blocker={blocker}
        locked={locked}
        pending={pending}
        dirty={dirty}
        childDirty={childDirty}
        publishPending={publish.isPending}
        offlinePending={offline.isPending}
        publishNote={publishNote}
        reloadError={reloadError}
        dupTriggerRef={dupTriggerRef}
        allow={allow}
        onPublishNoteChange={setPublishNote}
        onCloseOverlay={closeOverlay}
        onClearOverlay={() => setOverlay(null)}
        onReloadError={setReloadError}
        onConfirmReload={async () => {
          const cur = baselineRef.current;
          if (pending || !cur) return;
          setReloading(true);
          try {
            loadDraft(await api.agent(cur.id));
            closeOverlay(false);
          } finally {
            setReloading(false);
          }
        }}
        onConfirmDiscard={() => {
          const cur = baselineRef.current;
          if (!pending && cur) loadDraft(cur);
        }}
        onConfirmPublish={() =>
          full
            ? runOverlayMut(
                publish.isPending,
                () => publish.mutateAsync({ id: full.id, ...(publishNote.trim() ? { note: publishNote.trim() } : {}) }),
                (a) => (a?.publishedVersion ? `已发布 v${a.publishedVersion}` : '已发布'),
              )
            : Promise.resolve()
        }
        onConfirmOffline={() =>
          full
            ? runOverlayMut(
                offline.isPending,
                () => offline.mutateAsync(full.id),
                () => '专家已下线，再次发布即可恢复',
              )
            : Promise.resolve()
        }
        onRollingBackChange={setRollingBack}
        onRolledBack={(next) => {
          loadDraft(next);
          setOverlay(null);
        }}
      />
    </div>
  );
}
