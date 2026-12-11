import type { Agent, AgentInput, AgentPatch, AgentSummary, PermissionId } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { Check, Copy, Download, History, Play, PowerOff, Rocket, Trash2 } from 'lucide-react';
import { type ReactNode, type RefObject, useEffect, useRef, useState } from 'react';
import { type Path, type PathValue, useWatch } from 'react-hook-form';

import { AgentOverview } from '../../components/agent/agent-overview.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { DetailInspector } from '../../components/detail-inspector.js';
import { MemoryPanel } from '../../components/memory/memory-panel.js';
import { PageBody, PageTopbar } from '../../components/page.js';
import { Button } from '../../components/ui/button.js';
import { Field, FieldError, FieldLabel } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { defined } from '../../components/ui/part-class.js';
import { Switch } from '../../components/ui/switch.js';
import { Tabs, TabsList, TabsTrigger } from '../../components/ui/tabs.js';
import { can, hasAnyGrant } from '../../lib/access.js';
import { api, ApiError, errorMessage } from '../../lib/api.js';
import { downloadBlob } from '../../lib/browser-files.js';
import { cn } from '../../lib/cn.js';
import { type AgentInstruction, agentSections, agentTabs, type MemoryView } from '../../lib/detail-tabs.js';
import { focusOf } from '../../lib/dialog-guard.js';
import { applyProblemToForm, useFormBlocker } from '../../lib/form.js';
import * as Q from '../../lib/queries.js';
import { toast, toastError, toastSuccess } from '../../lib/toast.js';
import { useOptimisticValue } from '../../lib/use-optimistic-value.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { AgentConfigSection } from './agent-config-sections.js';
import { AgentInstructions, WorkspaceFilesBrowser } from './agent-panels.js';
import { ActionMenu, CompactSelect, DuplicateAgentDialog, TrialAgentDialog } from './create-agent-dialog.js';
import * as Sh from './shared.js';
import { VersionHistory } from './version-history.js';

type Overlay = null | 'reload' | 'cancel' | 'history' | 'duplicate' | 'publish' | 'offline' | 'trial';
type ConfirmSpec = {
  title: string;
  desc: string;
  label: string;
  tone?: 'default' | 'danger';
  disabled: boolean;
  onClose: () => void;
  onConfirm: () => Promise<void>;
  onError?: (e: unknown) => void;
  extra?: ReactNode;
};

export function AgentEditor(p: {
  agentId: string;
  summary: Pick<AgentSummary, 'name' | 'description' | 'enabled' | 'parentId'> & { updatedAt?: string | undefined };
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

  const [baseline, setBaseline] = useState(full);
  const [conflict, setConflict] = useState(false);
  const [overlay, setOverlay] = useState<Overlay>(null);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  const [rollingBack, setRollingBack] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [publishNote, setPublishNote] = useState('');
  const [childDirty, setChildDirty] = useState(false);
  const [childPending, setChildPending] = useState(false);
  const dupTriggerRef = useRef<HTMLButtonElement>(null);

  const isSubAgent = (full?.parentId ?? summary.parentId ?? null) !== null;
  const instruction = Sh.activeInstruction(Sh.asInstruction(search.tab) ?? search.instruction, permissions, isSubAgent);
  const [activeSection, setActiveSectionState] = useState<Sh.SectionId>(search.section ?? 'identity');
  useEffect(() => setActiveSectionState(search.section ?? 'identity'), [search.section]);
  useEffect(() => {
    const legacy = Sh.asInstruction(search.tab);
    if (legacy)
      void navigate({
        to: '/agents/$agentId',
        params: { agentId },
        search: (c) => ({ ...c, tab: 'instructions', instruction: legacy }),
        replace: true,
      });
  }, [search.tab, navigate, agentId]);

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
  const pending =
    update.isPending ||
    reloading ||
    rollingBack ||
    Boolean(p.externalPending) ||
    publish.isPending ||
    offline.isPending;

  useEffect(() => {
    if (!full || dirty || pending || (baseline?.id === full.id && baseline.updatedAt === full.updatedAt)) return;
    setBaseline(full);
    reset(Sh.draftFromInput(Sh.toInput(full)));
    setConflict(false);
  }, [full, baseline, dirty, pending, reset]);

  const guarded = dirty || childDirty;
  const locked = pending || childPending;
  const set = <K extends keyof Sh.AgentDraft>(key: K, value: Sh.AgentDraft[K]) => {
    rhf.setValue(key as Path<Sh.AgentDraft>, value as PathValue<Sh.AgentDraft, Path<Sh.AgentDraft>>, {
      shouldDirty: true,
    });
    rhf.clearErrors(key);
  };
  const loadDraft = (next: Agent) => {
    setBaseline(next);
    rhf.reset(Sh.draftFromInput(Sh.toInput(next)));
    setConflict(false);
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
        const [ci, ni] = [
          'instruction' in current.search ? current.search.instruction : undefined,
          'instruction' in next.search ? next.search.instruction : undefined,
        ];
        const [cv, nv] = [
          'view' in current.search ? current.search.view : undefined,
          'view' in next.search ? next.search.view : undefined,
        ];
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
    if (blocker.status === 'blocked') resetTab();
  }, [blocker.status, resetTab]);
  useEffect(() => {
    onPendingChange(locked);
    return () => onPendingChange(false);
  }, [locked, onPendingChange]);
  useEffect(() => {
    if (tab === 'files') document.getElementById('agent-files-detail')?.scrollIntoView({ block: 'start' });
  }, [tab]);

  const focusSection = (section: Sh.SectionId, fieldName?: string) => {
    if (tab !== 'config') setTab('config');
    if (activeSection !== section) {
      setActiveSectionState(section);
      void navigateSearch({ section });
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

  const save = rhf.handleSubmit(
    (draft) => {
      if (pending || !canSave || !baseline) return;
      const parsed = Sh.inputFromDraft(draft);
      const input: AgentPatch = {};
      for (const k of dirtyKeys) {
        if (k === 'effort') input.effort = parsed.effort ?? null;
        else (input as Record<keyof AgentPatch, unknown>)[k] = parsed[k];
      }
      if (!allow('agents.config.update')) for (const k of Sh.configKeys) delete input[k as keyof AgentPatch];
      if (!allow('agents.bindings.manage')) for (const k of Sh.bindingKeys) delete input[k as keyof AgentPatch];
      if (!allow('agents.enable')) delete input.enabled;
      update.mutate(
        { id: baseline.id, input, expectedUpdatedAt: baseline.updatedAt },
        {
          onSuccess: (saved) => {
            if (saved.kind === 'detail') loadDraft(saved.agent);
            toastSuccess('草稿已保存');
          },
          onError: (e) => {
            applyProblemToForm(rhf, e);
            if (e instanceof ApiError && e.status === 409) {
              setConflict(true);
              toastError(new Error('配置已被修改；当前草稿已保留，请加载最新配置后重新编辑。'));
            } else toastError(e);
          },
        },
      );
    },
    (invalid) => {
      const sec = (Object.keys(invalid) as Array<keyof AgentInput>).map((k) => Sh.errorSections[k]).find(Boolean);
      if (sec) focusSection(sec);
    },
  );

  if (availableTabs.length === 0) return null;

  const changeTab = (next: Sh.TabId, d?: { cancel: () => void }) =>
    next === optimisticTab || locked ? d?.cancel() : setTab(next);
  const blockedTab = blocker.status === 'blocked' && blocker.current?.pathname === blocker.next?.pathname;
  const allowedInvalid = Boolean(rhf.formState.errors.allowedTools);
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
  const confirmSpec: ConfirmSpec | null =
    blocker.status === 'blocked'
      ? {
          title:
            locked || (blockedTab && !childDirty)
              ? '当前操作尚未完成'
              : blockedTab
                ? '放弃未保存的修改并切换？'
                : '放弃未保存的更改？',
          desc: blockedTab
            ? childDirty
              ? `当前记忆、规则或输出风格还有未保存的内容，切换任务后会丢失。${full ? '配置草稿会保留。' : ''}`
              : '当前请求还在进行，请等待完成后再切换任务。'
            : full
              ? `「${full.name}」还有未保存的修改，离开后会丢失。可以先取消、保存后再离开。`
              : '当前专家的记忆、规则或输出风格还有未保存的修改，离开后会丢失。',
          label: blockedTab && childDirty ? '放弃并切换' : '放弃并离开',
          disabled: locked,
          onClose: () => blocker.reset?.(),
          onConfirm: async () => {
            if (!locked) blocker.proceed();
          },
        }
      : overlay === 'reload'
        ? {
            title: '放弃草稿并加载最新配置？',
            desc: '当前未保存的更改会丢失。加载失败时会保留当前草稿。',
            label: '放弃并加载',
            disabled: pending,
            onClose: () => closeOverlay(),
            onError: (e) => setReloadError(errorMessage(e)),
            extra: reloadError ? <FieldError>{reloadError}</FieldError> : null,
            onConfirm: async () => {
              if (pending || !baseline) return;
              setReloading(true);
              try {
                loadDraft(await api.agent(baseline.id));
                closeOverlay(false);
              } finally {
                setReloading(false);
              }
            },
          }
        : overlay === 'cancel'
          ? {
              title: '放弃未保存的修改？',
              desc: '当前未保存的更改会丢失，配置将恢复到上次保存的状态。',
              label: '放弃修改',
              disabled: pending,
              onClose: () => closeOverlay(),
              onConfirm: async () => {
                if (!pending && baseline) loadDraft(baseline);
                setOverlay(null);
              },
            }
          : overlay === 'publish' && full
            ? {
                title: `发布专家「${full.name}」`,
                desc: full.hasDraft
                  ? '当前草稿会生成新的线上版本并启用该专家；已保存的配置会原样发布。'
                  : '当前配置会生成新的线上版本并启用该专家。',
                label: '发布',
                tone: 'default',
                disabled: publish.isPending,
                onClose: () => closeOverlay(publish.isPending),
                extra: (
                  <Field className="gap-1.5" data-disabled={pending || publish.isPending}>
                    <FieldLabel htmlFor="agent-publish-note">发布说明（可选）</FieldLabel>
                    <Input
                      id="agent-publish-note"
                      disabled={pending || publish.isPending}
                      value={publishNote}
                      maxLength={200}
                      onChange={(e) => setPublishNote(e.target.value)}
                      placeholder="例如：调整系统提示词、绑定新技能"
                    />
                  </Field>
                ),
                onConfirm: () =>
                  runOverlayMut(
                    publish.isPending,
                    () =>
                      publish.mutateAsync({ id: full.id, ...(publishNote.trim() ? { note: publishNote.trim() } : {}) }),
                    (a) => (a?.publishedVersion ? `已发布 v${a.publishedVersion}` : '已发布'),
                  ),
              }
            : overlay === 'offline' && full
              ? {
                  title: `下线专家「${full.name}」`,
                  desc: '下线后线上不再接受新的对话、频道与定时任务；已发布版本会保留，再次发布即可恢复。',
                  label: '下线',
                  tone: 'default',
                  disabled: offline.isPending,
                  onClose: () => closeOverlay(offline.isPending),
                  onConfirm: () =>
                    runOverlayMut(
                      offline.isPending,
                      () => offline.mutateAsync(full.id),
                      () => '专家已下线，再次发布即可恢复',
                    ),
                }
              : null;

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

      <PageTopbar>
        <div className={cn('flex min-w-0 flex-wrap items-center gap-3', full && 'border-b pb-3')}>
          <Tabs
            value={optimisticTab}
            onValueChange={(n, d) => changeTab(n as Sh.TabId, d)}
            className={full ? 'hidden min-w-0 md:flex' : undefined}
          >
            <TabsList variant="line" aria-label={full ? '配置任务' : '专家任务'}>
              {availableTabs.map((i) => (
                <TabsTrigger key={i.id} value={i.id} disabled={locked}>
                  {i.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          {full && (
            <CompactSelect
              value={optimisticTab}
              disabled={locked}
              ariaLabel="配置任务"
              className="w-full md:hidden"
              options={availableTabs.map((i) => ({ value: i.id, label: i.label }))}
              onValueChange={(n, d) => changeTab(n as Sh.TabId, d)}
            />
          )}
          {full && tab === 'config' && (
            <div className="ml-auto flex min-w-0 flex-wrap items-center gap-2">
              <label
                data-disabled={pending}
                htmlFor="agent-enabled"
                className="-ml-1 inline-flex items-center gap-2 rounded-item p-1 text-sm text-muted-foreground transition-colors duration-150 ease-out-soft hover:bg-hover hover:text-fg"
              >
                <Switch
                  disabled={pending || !allow('agents.enable')}
                  id="agent-enabled"
                  checked={enabledVal}
                  onCheckedChange={(v) => set('enabled', v)}
                  aria-label="启用专家"
                  title={enabledVal ? '已启用，点击停用' : '已停用，点击启用'}
                />
                {enabledVal ? '已启用' : '已停用'}
              </label>
              <div className="flex min-w-0 flex-wrap items-center gap-2 [&>:last-child[data-variant=ghost][data-size=icon]]:-mr-2">
                {dirty && (
                  <span className="mr-1 inline-flex items-center gap-1.5 text-xs text-warning">
                    <span className="size-1.5 rounded-full bg-warning" aria-hidden="true" /> 未保存
                  </span>
                )}
                {allowedInvalid && (
                  <span className="mr-1 flex items-center gap-1.5 text-sm text-danger">
                    <span id="agent-save-hint" role="alert">
                      「权限」里的自定义工具格式无效
                    </span>
                    <Button
                      type="button"
                      variant="link"
                      size="xs"
                      onClick={() => focusSection('permissions', 'allowedTools')}
                    >
                      去修正
                    </Button>
                  </span>
                )}
                {dirty && (
                  <Button variant="outline" disabled={pending} onClick={() => setOverlay('cancel')}>
                    取消
                  </Button>
                )}
                <Button
                  disabled={!dirty || pending || allowedInvalid || !canSave}
                  aria-busy={pending}
                  aria-describedby={allowedInvalid ? 'agent-save-hint' : undefined}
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
                {allow('agents.config.update') && allow('agents.use') && (
                  <Button variant="outline" disabled={pending} onClick={() => setOverlay('trial')}>
                    <Play /> 试跑
                  </Button>
                )}
                {allow('agents.publish') && (
                  <Button
                    disabled={pending || guarded}
                    title={guarded ? '先保存草稿再发布' : undefined}
                    onClick={() => {
                      setPublishNote('');
                      setOverlay('publish');
                    }}
                  >
                    <Rocket /> 发布
                  </Button>
                )}
                {allow('agents.versions.read') && (
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="版本历史"
                    title="配置版本历史"
                    disabled={pending}
                    onClick={() => setOverlay('history')}
                  >
                    <History />
                  </Button>
                )}
                <ActionMenu
                  triggerRef={dupTriggerRef}
                  disabled={pending}
                  contentClassName="w-40"
                  items={[
                    allow('agents.clone') && {
                      label: '克隆专家',
                      icon: Copy,
                      disabled: pending || dirty,
                      onSelect: () => setOverlay('duplicate'),
                    },
                    allow('agents.export') && {
                      label: exporting ? '导出中…' : '导出 ZIP',
                      icon: Download,
                      disabled: exporting,
                      onSelect: async () => {
                        setExporting(true);
                        try {
                          downloadBlob(
                            await api.exportAgent(full.id, undefined, (ws) => ws.forEach((w) => toast.warning(w))),
                            `${full.slug}.zip`,
                          );
                        } catch (e) {
                          toastError(e);
                        } finally {
                          setExporting(false);
                        }
                      },
                    },
                    allow('agents.enable') &&
                      full.enabled && {
                        label: '下线专家',
                        icon: PowerOff,
                        disabled: pending || guarded,
                        onSelect: () => setOverlay('offline'),
                      },
                    allow('agents.delete') && {
                      label: '删除专家',
                      icon: Trash2,
                      danger: true,
                      disabled: pending,
                      onSelect: p.onDeleteRequest,
                    },
                  ]}
                />
              </div>
            </div>
          )}
        </div>
      </PageTopbar>

      <PageBody className="-mx-4 gap-5 px-4 pt-2">
        {tab === 'overview' && (
          <AgentOverview
            agentId={agentId}
            agent={summary}
            config={full}
            permissions={permissions}
            canReadKnowledge={can(me.data, 'knowledge.read')}
            canViewRuns={Boolean(p.canViewRuns)}
            usageDays={search.usageDays ?? 30}
            onNavigate={navigateSearch}
          />
        )}
        {full && tab === 'config' && (
          <div className="grid items-start gap-5 md:grid-cols-[220px_minmax(0,1fr)]">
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
                  if (dirty && !pending) void save();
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
        )}
        {tab === 'files' && (
          <WorkspaceFilesBrowser
            id="agent-files-detail"
            agentId={agentId}
            activeFile={search.file}
            onFileChange={(file) => void navigateSearch({ file })}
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

      <ConfirmDialog
        open={confirmSpec !== null}
        onClose={() => confirmSpec?.onClose()}
        title={confirmSpec?.title ?? ''}
        description={confirmSpec?.desc ?? ''}
        {...defined({
          confirmLabel: confirmSpec?.label,
          tone: confirmSpec?.tone,
          confirmDisabled: confirmSpec?.disabled,
          onError: confirmSpec?.onError,
        })}
        onConfirm={async () => {
          await confirmSpec?.onConfirm();
        }}
      >
        {confirmSpec?.extra}
      </ConfirmDialog>
      {full && overlay === 'trial' && (
        <TrialAgentDialog agentId={full.id} disabled={pending} onClose={() => setOverlay(null)} />
      )}
      {full && (
        <DetailInspector
          item={overlay === 'history' ? full : null}
          onClose={() => !pending && setOverlay(null)}
          title="版本历史"
          description="每次保存生成一份快照。回滚会恢复完整定义、生成新版本并设为线上。"
          closeDisabled={pending}
        >
          {(cur) => (
            <VersionHistory
              agentId={cur.id}
              current={cur}
              active={overlay === 'history'}
              saving={pending}
              dirty={dirty}
              canRestore={allow('agents.versions.restore') && allow('agents.publish')}
              canEvaluate={allow('eval.execute')}
              onPendingChange={setRollingBack}
              onRolledBack={(next) => {
                loadDraft(next);
                setOverlay(null);
              }}
            />
          )}
        </DetailInspector>
      )}
      {full && overlay === 'duplicate' && (
        <DuplicateAgentDialog agent={full} onClose={() => setOverlay(null)} getReturnFocus={focusOf(dupTriggerRef)} />
      )}
    </div>
  );
}
