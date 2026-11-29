import type { Agent, AgentInput, AgentPatch, PermissionId } from '@agentport/shared';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import {
  Check,
  Copy,
  Download,
  EllipsisVertical,
  History,
  Play,
  PowerOff,
  Rocket,
  Trash2,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { type Path, type PathValue, useController } from 'react-hook-form';
import { PageBody, PageTopbar } from '../../components/page.js';
import { Button } from '../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/select.js';
import { Switch } from '../../components/ui/switch.js';
import { Tabs, TabsList, TabsTrigger } from '../../components/ui/tabs.js';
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
import { AgentSharedTabBody } from './agent-tabs.js';
import { CapabilitySection } from './editor/capability-section.js';
import { useAgentCatalogs } from './editor/catalog-preview.js';
import { AgentEditorDialogs, type EditorModal } from './editor/editor-dialogs.js';
import {
  BehaviorSection,
  IdentitySection,
  LimitsSection,
  PermissionsSection,
} from './editor/form-sections.js';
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
  useAgentTabNavigation,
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
  const [canUpdateConfig, canEnable, canPublish, canBindings] = [
    allow('agents.config.update'),
    allow('agents.enable'),
    allow('agents.publish'),
    allow('agents.bindings.manage'),
  ];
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
          for (const w of warnings) toast.warning(w);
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
        .map((k) => errorSections[k])
        .find((s): s is SectionId => s !== undefined);
      if (!section) return;
      focusSection(section);
      requestAnimationFrame(() => {
        const target = document
          .getElementById(`agent-${section}`)
          ?.querySelector<HTMLElement>('[aria-invalid="true"]');
        target?.scrollIntoView({ block: 'center' });
        target?.focus();
      });
    },
  );

  const configDisabled = pending || !canUpdateConfig;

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

      <PageTopbar>
        <div className="flex min-w-0 flex-wrap items-center gap-3 border-b pb-3">
          <Tabs
            value={nav.optimisticTab}
            onValueChange={(next, details) =>
              next === nav.optimisticTab || locked
                ? details?.cancel()
                : nav.setTab(next as typeof activeTab)
            }
            className="hidden min-w-0 md:flex"
          >
            <TabsList variant="line" aria-label="配置任务">
              {availableTabs.map((item) => (
                <TabsTrigger key={item.id} value={item.id} disabled={locked}>
                  {item.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          <Select
            value={nav.optimisticTab}
            disabled={locked}
            items={availableTabs.map((item) => ({ value: item.id, label: item.label }))}
            onValueChange={(next, details) =>
              next === null || next === nav.optimisticTab || locked
                ? details.cancel()
                : nav.setTab(next as typeof activeTab)
            }
          >
            <SelectTrigger className="w-full md:hidden" aria-label="配置任务">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {availableTabs.map((item) => (
                  <SelectItem key={item.id} value={item.id}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
          {activeTab === 'config' ? (
            <div className="ml-auto flex min-w-0 flex-wrap items-center gap-2">
              <label
                data-disabled={pending}
                htmlFor="agent-enabled"
                className="-ml-1 inline-flex items-center gap-2 rounded-item p-1 text-sm text-muted-foreground transition-colors duration-150 ease-out-soft hover:bg-hover hover:text-fg"
              >
                <Switch
                  disabled={pending || !canEnable}
                  id="agent-enabled"
                  checked={enabledField.value}
                  onCheckedChange={enabledField.onChange}
                  aria-label="启用专家"
                  title={enabledField.value ? '已启用，点击停用' : '已停用，点击启用'}
                />
                {enabledField.value ? '已启用' : '已停用'}
              </label>
              <div className="flex min-w-0 flex-wrap items-center gap-2 [&>:last-child[data-variant=ghost][data-size=icon]]:-mr-2">
                {dirty ? (
                  <span className="mr-1 inline-flex items-center gap-1.5 text-xs text-warning">
                    <span className="size-1.5 rounded-full bg-warning" aria-hidden="true" />
                    未保存
                  </span>
                ) : null}
                {saveHint ? (
                  <span className="mr-1 flex items-center gap-1.5 text-sm text-danger">
                    <span id="agent-save-hint" role="alert">
                      {saveHint}
                    </span>
                    <Button
                      type="button"
                      variant="link"
                      size="xs"
                      onClick={() => focusSection('permissions', 'agent-allowed-tools')}
                    >
                      去修正
                    </Button>
                  </span>
                ) : null}
                {dirty ? (
                  <Button variant="outline" disabled={pending} onClick={() => setModal('cancel')}>
                    取消
                  </Button>
                ) : null}
                <Button
                  disabled={!dirty || pending || saveHint !== null || !canSave}
                  aria-busy={pending}
                  aria-describedby={saveHint ? 'agent-save-hint' : undefined}
                  onClick={save}
                >
                  {pending ? (
                    '保存中…'
                  ) : dirty ? (
                    '保存草稿'
                  ) : (
                    <>
                      <Check data-icon="inline-start" /> 已保存
                    </>
                  )}
                </Button>
                {canUpdateConfig && allow('agents.use') ? (
                  <Button variant="outline" disabled={pending} onClick={() => setModal('trial')}>
                    <Play /> 试跑
                  </Button>
                ) : null}
                {canPublish ? (
                  <Button
                    disabled={pending || guarded}
                    title={guarded ? '先保存草稿再发布' : undefined}
                    onClick={() => setModal('publish')}
                  >
                    <Rocket /> 发布
                  </Button>
                ) : null}
                {allow('agents.versions.read') ? (
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="版本历史"
                    title="配置版本历史"
                    disabled={pending}
                    onClick={() => setModal('history')}
                  >
                    <History />
                  </Button>
                ) : null}
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button
                        ref={duplicateTriggerRef}
                        variant="ghost"
                        size="icon"
                        aria-label="更多操作"
                        disabled={pending}
                      />
                    }
                  >
                    <EllipsisVertical />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" sideOffset={4} className="w-40">
                    <DropdownMenuGroup>
                      {allow('agents.clone') ? (
                        <DropdownMenuItem
                          disabled={pending || dirty}
                          onSelect={() => setModal('duplicate')}
                        >
                          <Copy /> 克隆专家
                        </DropdownMenuItem>
                      ) : null}
                      {allow('agents.export') ? (
                        <DropdownMenuItem disabled={exporting} onSelect={() => void download()}>
                          <Download /> {exporting ? '导出中…' : '导出 ZIP'}
                        </DropdownMenuItem>
                      ) : null}
                      {canEnable && agent.enabled ? (
                        <DropdownMenuItem
                          disabled={pending || guarded}
                          onSelect={() => setModal('offline')}
                        >
                          <PowerOff /> 下线专家
                        </DropdownMenuItem>
                      ) : null}
                    </DropdownMenuGroup>
                    {allow('agents.delete') ? (
                      <DropdownMenuItem
                        variant="destructive"
                        disabled={pending}
                        onSelect={onDeleteRequest}
                      >
                        <Trash2 /> 删除专家
                      </DropdownMenuItem>
                    ) : null}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </div>
          ) : null}
        </div>
      </PageTopbar>

      <PageBody className="-mx-4 gap-5 px-4 pt-2">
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
                onSubmit={(e) => {
                  e.preventDefault();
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
                      disabled={pending || !canBindings}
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
        ) : (
          <AgentSharedTabBody
            tab={activeTab}
            agentId={agent.id}
            agent={agent}
            config={agent}
            permissions={permissions}
            canReadKnowledge={catalogs.canKnowledge}
            canViewRuns={canViewRuns}
            nav={nav}
            files={files}
            dirty={dirty}
            pending={pending}
            canVersionsRead={allow('agents.versions.read')}
            onOpenHistory={() => setModal('history')}
            onChildDirty={setChildDirty}
            onChildPending={setChildPending}
          />
        )}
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
