import type { Agent, AgentInput, AgentPatch, PermissionId } from '@agentport/shared';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { useEffect, useRef, useState } from 'react';
import { type Path, type PathValue, useController } from 'react-hook-form';
import { AgentOverview } from '../../components/agent/agent-overview.js';
import { MemoryPanel } from '../../components/memory/memory-panel.js';
import { PageBody } from '../../components/page.js';
import { Button } from '../../components/ui/button.js';
import { hasAnyGrant } from '../../lib/access.js';
import { ApiError, api } from '../../lib/api.js';
import { downloadBlob } from '../../lib/browser-files.js';
import { cn } from '../../lib/cn.js';
import { agentSections as sectionItems, agentTabs as tabItems } from '../../lib/detail-tabs.js';
import { applyProblemToForm } from '../../lib/form.js';
import {
  useAgentFiles,
  useOfflineAgent,
  usePublishAgent,
  useUpdateAgent,
} from '../../lib/queries.js';
import { toast, toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { AgentInstructions } from './agent-instructions.js';
import { CapabilitySection } from './editor/capability-section.js';
import { AgentEditorDialogs, type EditorModal } from './editor/editor-dialogs.js';
import { AgentEditorTopbar } from './editor/editor-topbar.js';
import { AgentFilesTab } from './editor/files-tab.js';
import { BehaviorSection, IdentitySection } from './editor/identity-behavior-sections.js';
import { LimitsSection, PermissionsSection } from './editor/permissions-limits-sections.js';
import { useAgentCatalogs } from './editor/use-agent-catalogs.js';
import { useAgentTabNavigation } from './editor/use-agent-tabs.js';
import {
  type AgentDraft,
  activeAgentTab,
  activeInstruction,
  agentFormSchema,
  asInstruction,
  bindingKeys,
  canOpenTab,
  configKeys,
  draftFromInput,
  errorSections,
  inputFromDraft,
  type SectionId,
  toInput,
} from './shared.js';

export function AgentEditor({
  agent,
  permissions,
  canViewRuns = false,
  deletePending = false,
  onDirtyChange,
  onPendingChange,
  onDeleteRequest,
}: {
  agent: Agent;
  permissions: readonly PermissionId[];
  canViewRuns?: boolean;
  deletePending?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  onPendingChange: (pending: boolean) => void;
  onDeleteRequest: () => void;
}) {
  const allow = (id: PermissionId) => hasAnyGrant(permissions, id);
  const canUpdateConfig = allow('agents.config.update');
  const canEnable = allow('agents.enable');
  const canPublish = allow('agents.publish');
  const canBindings = allow('agents.bindings.manage');
  const availableTabs = tabItems.filter((item) => canOpenTab(item.id, permissions));

  const update = useUpdateAgent();
  const publish = usePublishAgent();
  const offline = useOfflineAgent();

  const [baseline, setBaseline] = useState(agent);
  const [conflict, setConflict] = useState(false);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  const [rollingBack, setRollingBack] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [modal, setModal] = useState<EditorModal>(null);
  const [childDirty, setChildDirty] = useState(false);
  const [childPending, setChildPending] = useState(false);
  const duplicateTriggerRef = useRef<HTMLButtonElement>(null);

  const pending =
    update.isPending ||
    reloading ||
    rollingBack ||
    deletePending ||
    publish.isPending ||
    offline.isPending;
  const rhf = useZodForm(agentFormSchema, { defaultValues: draftFromInput(toInput(agent)) });
  const enabledField = useController({ control: rhf.control, name: 'enabled' }).field;
  const catalogs = useAgentCatalogs({ agent, control: rhf.control, canBindings });
  const dirty = rhf.formState.isDirty;
  const guarded = dirty || childDirty;
  const locked = pending || childPending;

  const nav = useAgentTabNavigation({
    agentId: agent.id,
    resolveTab: (raw) => activeAgentTab(raw, permissions),
    resolveInstruction: (rawTab, rawInst) =>
      activeInstruction(asInstruction(rawTab) ?? rawInst, permissions, agent.parentId !== null),
    guarded,
    locked,
    childDirty,
    defaultTab: 'config',
  });
  const activeTab = nav.tab;
  const instruction = nav.instruction;
  const sectionFromUrl = nav.search.section ?? 'identity';
  const [activeSection, setActiveSectionState] = useState<SectionId>(sectionFromUrl);
  useEffect(() => setActiveSectionState(sectionFromUrl), [sectionFromUrl]);

  const files = useAgentFiles(agent.id, activeTab === 'files');
  const set = <K extends keyof AgentDraft>(key: K, value: AgentDraft[K]): void => {
    rhf.setValue(key as Path<AgentDraft>, value as PathValue<AgentDraft, Path<AgentDraft>>, {
      shouldDirty: true,
    });
    rhf.clearErrors(key);
  };
  const loadDraft = (next: Agent): void => {
    setBaseline(next);
    rhf.reset(draftFromInput(toInput(next)));
    setConflict(false);
  };
  const reload = async (): Promise<void> => {
    setReloading(true);
    try {
      loadDraft(await api.agent(baseline.id));
      setModal(null);
      setReloadError(null);
    } finally {
      setReloading(false);
    }
  };
  const download = async (): Promise<void> => {
    setExporting(true);
    try {
      downloadBlob(
        await api.exportAgent(agent.id, undefined, (warnings) => {
          for (const warning of warnings) toast.warning(warning);
        }),
        `${agent.slug}.zip`,
      );
    } catch (error) {
      toastError(error);
    } finally {
      setExporting(false);
    }
  };

  useEffect(() => {
    onDirtyChange?.(guarded || locked);
  }, [guarded, locked, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  useEffect(() => {
    onPendingChange(locked);
    return () => onPendingChange(false);
  }, [locked, onPendingChange]);
  useEffect(() => {
    if (activeTab === 'files')
      document.getElementById('agent-files-detail')?.scrollIntoView({ block: 'start' });
  }, [activeTab]);

  const focusSection = (section: SectionId, fieldId?: string): void => {
    if (activeTab !== 'config') nav.setTab('config');
    if (activeSection !== section) {
      setActiveSectionState(section);
      void nav.navigateSearch({ section });
    }
    requestAnimationFrame(() => {
      const target = document.getElementById(fieldId ?? `agent-${section}`);
      target?.scrollIntoView({ block: fieldId ? 'center' : 'start' });
      if (fieldId) (target as HTMLElement | null)?.focus();
    });
  };

  const dirtyKeys = Object.keys(rhf.formState.dirtyFields) as Array<keyof AgentDraft>;
  const unauthorizedDirty =
    (dirtyKeys.some((k) => configKeys.includes(k)) && !canUpdateConfig) ||
    (dirtyKeys.some((k) => bindingKeys.includes(k)) && !canBindings) ||
    (dirtyKeys.includes('enabled') && !canEnable);
  const canSave = (canUpdateConfig || canEnable || canBindings) && !unauthorizedDirty;
  const saveHint = rhf.formState.errors.allowedTools ? '「权限」里的自定义工具格式无效' : null;

  const save = rhf.handleSubmit(
    (draft) => {
      if (pending || !canSave) return;
      const full = inputFromDraft(draft);
      const input: AgentPatch = {};
      for (const key of dirtyKeys) {
        if (key === 'effort') input.effort = full.effort ?? null;
        else (input as Record<keyof AgentPatch, unknown>)[key] = full[key];
      }
      if (!canUpdateConfig) for (const key of configKeys) delete input[key as keyof AgentPatch];
      if (!canBindings) for (const key of bindingKeys) delete input[key as keyof AgentPatch];
      if (!canEnable) delete input.enabled;
      update.mutate(
        { id: baseline.id, input, expectedUpdatedAt: baseline.updatedAt },
        {
          onSuccess: (saved) => {
            if (saved.kind === 'detail') loadDraft(saved.agent);
            toastSuccess('草稿已保存');
          },
          onError: (error) => {
            applyProblemToForm(rhf, error);
            if (error instanceof ApiError && error.status === 409) {
              setConflict(true);
              toastError(new Error('配置已被修改；当前草稿已保留，请加载最新配置后重新编辑。'));
              return;
            }
            toastError(error);
          },
        },
      );
    },
    (invalid) => {
      const section = (Object.keys(invalid) as Array<keyof AgentInput>)
        .map((key) => errorSections[key])
        .find((item): item is SectionId => item !== undefined);
      if (section) {
        focusSection(section);
        requestAnimationFrame(() => {
          const target = document
            .getElementById(`agent-${section}`)
            ?.querySelector<HTMLElement>('[aria-invalid="true"]');
          target?.scrollIntoView({ block: 'center' });
          target?.focus();
        });
      }
    },
  );

  const configDisabled = pending || !canUpdateConfig;
  const bindingsDisabled = pending || !canBindings;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-5">
      {conflict ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 py-2 text-sm">
          <p>配置已被修改，当前草稿已保留。加载最新配置会放弃此草稿。</p>
          <Button
            variant="outline"
            size="sm"
            disabled={pending}
            onClick={() => {
              setModal('reload');
              setReloadError(null);
            }}
          >
            加载最新配置
          </Button>
        </div>
      ) : null}

      <AgentEditorTopbar
        availableTabs={availableTabs}
        optimisticTab={nav.optimisticTab}
        tab={activeTab}
        locked={locked}
        pending={pending}
        dirty={dirty}
        guarded={guarded}
        exporting={exporting}
        agentEnabled={agent.enabled}
        enabledValue={enabledField.value}
        onEnabledChange={enabledField.onChange}
        canEnable={canEnable}
        canSave={canSave}
        canUpdateConfig={canUpdateConfig}
        canUse={allow('agents.use')}
        canPublish={canPublish}
        canVersionsRead={allow('agents.versions.read')}
        canClone={allow('agents.clone')}
        canExport={allow('agents.export')}
        canDelete={allow('agents.delete')}
        saveHint={saveHint}
        duplicateTriggerRef={duplicateTriggerRef}
        onTabChange={nav.setTab}
        onFixInvalid={() => focusSection('permissions', 'agent-allowed-tools')}
        onSave={save}
        onDownload={() => void download()}
        onOpenModal={setModal}
        onDeleteRequest={onDeleteRequest}
      />

      <PageBody className="-mx-4 gap-5 px-4 pt-2">
        {activeTab === 'overview' ? (
          <AgentOverview
            agentId={agent.id}
            agent={agent}
            config={agent}
            permissions={permissions}
            canReadKnowledge={catalogs.canKnowledge}
            canViewRuns={canViewRuns}
            usageDays={nav.search.usageDays ?? 30}
            onNavigate={nav.navigateSearch}
          />
        ) : null}
        {activeTab === 'config' ? (
          <div className="grid items-start gap-5 md:grid-cols-[220px_minmax(0,1fr)]">
            <nav aria-label="配置分区" className="min-w-0">
              <ul className="flex flex-wrap gap-1 md:-mx-2 md:flex-col md:flex-nowrap md:gap-0.5">
                {sectionItems.map((item) => (
                  <li key={item.id} className="min-w-0">
                    <ButtonPrimitive
                      aria-current={activeSection === item.id ? 'true' : undefined}
                      onClick={() => focusSection(item.id)}
                      className={cn(
                        'flex w-full items-center rounded-icon px-2 py-1.5 text-sm transition-colors duration-150 ease-out-soft md:text-left',
                        activeSection === item.id
                          ? 'bg-selected font-medium text-selected-foreground'
                          : 'text-muted-foreground hover:bg-hover',
                      )}
                    >
                      {item.label}
                    </ButtonPrimitive>
                  </li>
                ))}
              </ul>
            </nav>
            <div className="min-w-0">
              <form
                noValidate
                onSubmit={(event) => {
                  event.preventDefault();
                  if (dirty && !pending) return save();
                }}
              >
                <div className="cds-card-surface rounded-card bg-surface px-6 py-5">
                  {activeSection === 'identity' ? (
                    <IdentitySection agentSlug={agent.slug} rhf={rhf} disabled={configDisabled} />
                  ) : null}
                  {activeSection === 'behavior' ? (
                    <BehaviorSection rhf={rhf} disabled={configDisabled} catalogs={catalogs} />
                  ) : null}
                  {activeSection === 'capability' ? (
                    <CapabilitySection
                      agent={agent}
                      control={rhf.control}
                      disabled={bindingsDisabled}
                      catalogs={catalogs}
                      onSetBindings={(b) => set('pluginBindings', b)}
                    />
                  ) : null}
                  {activeSection === 'permissions' ? (
                    <PermissionsSection
                      isSubAgent={agent.parentId !== null}
                      rhf={rhf}
                      disabled={configDisabled}
                      onUpdateTools={(allowed, disallowed) => {
                        set('allowedTools', allowed);
                        set('disallowedTools', disallowed);
                      }}
                    />
                  ) : null}
                  {activeSection === 'limits' ? (
                    <LimitsSection
                      agent={agent}
                      rhf={rhf}
                      disabled={configDisabled}
                      pending={pending}
                      canUpdateConfig={canUpdateConfig}
                      catalogs={catalogs}
                    />
                  ) : null}
                </div>
              </form>
            </div>
          </div>
        ) : null}
        {activeTab === 'files' ? (
          <AgentFilesTab
            files={files}
            activeFile={nav.search.file ?? '.mcp.json'}
            onFileChange={(file) => nav.navigateSearch({ file })}
            dirty={dirty}
            canVersionsRead={allow('agents.versions.read')}
            pending={pending}
            onOpenHistory={() => setModal('history')}
          />
        ) : null}
        {activeTab === 'memory' ? (
          <div className="min-w-0 cds-card-surface rounded-card bg-surface px-6 py-5">
            <MemoryPanel
              agentId={agent.id}
              canWrite={allow('agents.memory.write')}
              view={nav.search.view ?? 'overview'}
              onViewChange={(view) => nav.confirmChildSwitch({ view })}
              onDirtyChange={setChildDirty}
              onPendingChange={setChildPending}
            />
          </div>
        ) : null}
        {activeTab === 'instructions' && instruction ? (
          <AgentInstructions
            agentId={agent.id}
            permissions={permissions}
            instruction={instruction}
            isSubAgent={agent.parentId !== null}
            onInstructionChange={(next) => nav.confirmChildSwitch({ instruction: next })}
            onDirtyChange={setChildDirty}
            onPendingChange={setChildPending}
          />
        ) : null}
      </PageBody>

      <AgentEditorDialogs
        agent={agent}
        modal={modal}
        setModal={setModal}
        pending={pending}
        locked={locked}
        dirty={dirty}
        childDirty={childDirty}
        blockedTabSwitch={nav.blockedTabSwitch}
        blocker={nav.blocker}
        publish={publish}
        offline={offline}
        reloadError={reloadError}
        setReloadError={setReloadError}
        onReload={reload}
        onDiscardChanges={() => loadDraft(baseline)}
        duplicateTriggerRef={duplicateTriggerRef}
        canVersionsRestore={allow('agents.versions.restore')}
        canPublish={canPublish}
        canEvaluate={allow('eval.execute')}
        onLoadDraft={loadDraft}
        onRollingBackChange={setRollingBack}
      />
    </div>
  );
}
