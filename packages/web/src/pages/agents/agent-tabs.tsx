import type { Agent, AgentSummary, PermissionId } from '@agentport/shared';
import { type ComponentType, type RefObject, useEffect, useState } from 'react';
import { AgentOverview } from '../../components/agent/agent-overview.js';
import { HooksPanel, WorkflowsPanel } from '../../components/agent/instruction-panels.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { ActionConfirm, useActionConfirm } from '../../components/list-scaffold.js';
import {
  MemoryPanel,
  OutputStylesPanel,
  RulesPanel,
} from '../../components/memory/memory-panel.js';
import { PageBody, PageTopbar } from '../../components/page.js';
import { Tabs, TabsList, TabsTrigger } from '../../components/ui/tabs.js';
import { hasAnyGrant } from '../../lib/access.js';
import { type AgentInstruction, agentTabs as tabItems } from '../../lib/detail-tabs.js';
import { useAgentFiles } from '../../lib/queries.js';
import { useEditStateNotify } from '../../lib/use-edit-state-notify.js';
import { AgentFilesTab } from './editor/files-tab.js';
import {
  activeInstruction,
  asInstruction,
  availableInstructions,
  canOpenTab,
  normalizeTab,
  type TabId,
  useAgentTabNavigation,
} from './shared.js';

const WRITE_PERMISSIONS: Record<AgentInstruction, PermissionId> = {
  rules: 'agents.rules.write',
  styles: 'agents.styles.write',
  workflows: 'agents.workflows.write',
  hooks: 'agents.hooks.write',
};

const INSTRUCTION_PANELS: Record<
  AgentInstruction,
  ComponentType<{
    agentId: string;
    canWrite: boolean;
    onDirtyChange: (dirty: boolean) => void;
    onPendingChange: (pending: boolean) => void;
  }>
> = {
  rules: RulesPanel,
  styles: OutputStylesPanel,
  workflows: WorkflowsPanel,
  hooks: HooksPanel,
};

function AgentInstructions({
  agentId,
  permissions,
  instruction,
  isSubAgent = false,
  onInstructionChange,
  onDirtyChange,
  onPendingChange,
}: {
  agentId: string;
  permissions: readonly PermissionId[];
  instruction: AgentInstruction;
  isSubAgent?: boolean;
  onInstructionChange: (next: AgentInstruction) => void;
  onDirtyChange: (dirty: boolean) => void;
  onPendingChange: (pending: boolean) => void;
}) {
  const options = availableInstructions(permissions, isSubAgent);
  const Panel = INSTRUCTION_PANELS[instruction];
  const [dirty, setDirty] = useState(false);
  const [pending, setPending] = useState(false);
  useEditStateNotify(dirty, pending, onDirtyChange, onPendingChange);

  const confirmSwitch = useActionConfirm<AgentInstruction>(async (next) =>
    onInstructionChange(next),
  );

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {options.length > 1 ? (
        <Tabs
          value={instruction}
          onValueChange={(next) => {
            const target = next as AgentInstruction;
            if (target === instruction || pending) return;
            if (dirty) confirmSwitch.ask(target);
            else onInstructionChange(target);
          }}
        >
          <TabsList aria-label="指令类型">
            {options.map((item) => (
              <TabsTrigger
                key={item.id}
                value={item.id}
                aria-disabled={pending}
                title={pending ? '正在保存，稍后可切换' : undefined}
                className={
                  pending ? 'cursor-not-allowed aria-disabled:pointer-events-auto' : undefined
                }
              >
                {item.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      ) : null}
      <div className="min-w-0 cds-card-surface rounded-card bg-surface px-6 py-5">
        <Panel
          agentId={agentId}
          canWrite={hasAnyGrant(permissions, WRITE_PERMISSIONS[instruction])}
          onDirtyChange={setDirty}
          onPendingChange={setPending}
        />
      </div>
      <ActionConfirm
        state={confirmSwitch}
        title="放弃未保存的修改并切换？"
        description="当前指令还有未保存的内容，切换后会丢失。"
        confirmLabel="放弃并切换"
      />
    </div>
  );
}

export function AgentSharedTabBody({
  tab,
  agentId,
  agent,
  config,
  permissions,
  canReadKnowledge,
  canViewRuns,
  nav,
  files,
  readonlyFiles,
  dirty,
  pending,
  canVersionsRead,
  onOpenHistory,
  onChildDirty,
  onChildPending,
}: {
  tab: TabId;
  agentId: string;
  agent: Pick<AgentSummary, 'description' | 'enabled' | 'parentId'> & {
    updatedAt?: string | undefined;
  };
  config: Agent | null;
  permissions: readonly PermissionId[];
  canReadKnowledge?: boolean;
  canViewRuns: boolean;
  nav: ReturnType<typeof useAgentTabNavigation>;
  files: ReturnType<typeof useAgentFiles>;
  readonlyFiles?: boolean;
  dirty?: boolean;
  pending?: boolean;
  canVersionsRead?: boolean;
  onOpenHistory?: () => void;
  onChildDirty: (d: boolean) => void;
  onChildPending: (p: boolean) => void;
}) {
  const isSubAgent = (agent.parentId ?? null) !== null;
  return (
    <>
      {tab === 'overview' ? (
        <AgentOverview
          agentId={agentId}
          agent={agent}
          config={config}
          permissions={permissions}
          {...(canReadKnowledge === undefined ? {} : { canReadKnowledge })}
          canViewRuns={canViewRuns}
          usageDays={nav.search.usageDays ?? 30}
          onNavigate={nav.navigateSearch}
        />
      ) : null}
      {tab === 'memory' ? (
        <div className="min-w-0 cds-card-surface rounded-card bg-surface px-6 py-5">
          <MemoryPanel
            agentId={agentId}
            canWrite={hasAnyGrant(permissions, 'agents.memory.write')}
            view={nav.search.view ?? 'overview'}
            onViewChange={(view) => nav.confirmChildSwitch({ view })}
            onDirtyChange={onChildDirty}
            onPendingChange={onChildPending}
          />
        </div>
      ) : null}
      {tab === 'instructions' && nav.instruction ? (
        <AgentInstructions
          agentId={agentId}
          permissions={permissions}
          instruction={nav.instruction}
          isSubAgent={isSubAgent}
          onInstructionChange={(next) => nav.confirmChildSwitch({ instruction: next })}
          onDirtyChange={onChildDirty}
          onPendingChange={onChildPending}
        />
      ) : null}
      {tab === 'files' ? (
        <AgentFilesTab
          files={files}
          activeFile={readonlyFiles ? nav.search.file : (nav.search.file ?? '.mcp.json')}
          onFileChange={(file) => nav.navigateSearch({ file })}
          {...(readonlyFiles
            ? { readonlyMode: true }
            : {
                dirty: Boolean(dirty),
                canVersionsRead: Boolean(canVersionsRead),
                pending: Boolean(pending),
                ...(onOpenHistory ? { onOpenHistory } : {}),
              })}
        />
      ) : null}
    </>
  );
}

export type RestrictedAgentSummary = Pick<AgentSummary, 'description' | 'enabled' | 'parentId'> & {
  updatedAt?: string | undefined;
};

export function RestrictedAgentTabs({
  agentId,
  agent,
  canViewRuns,
  permissions,
  onPendingChange,
  externalPending = false,
  settleNavigationRef,
}: {
  agentId: string;
  agent: RestrictedAgentSummary;
  canViewRuns: boolean;
  permissions: readonly PermissionId[];
  onPendingChange: (pending: boolean) => void;
  externalPending?: boolean;
  settleNavigationRef: RefObject<(() => void) | null>;
}) {
  const available = tabItems.filter(
    (item) => item.id !== 'config' && canOpenTab(item.id, permissions),
  );
  const [childDirty, setChildDirty] = useState(false);
  const [childPending, setChildPending] = useState(false);
  const pending = childPending || externalPending;

  useEffect(() => {
    onPendingChange(childPending);
    return () => onPendingChange(false);
  }, [childPending, onPendingChange]);

  const nav = useAgentTabNavigation({
    agentId,
    resolveTab: (v) => {
      const req = normalizeTab(v);
      return available.some((i) => i.id === req)
        ? (req as TabId)
        : (available[0]?.id ?? 'overview');
    },
    resolveInstruction: (rawTab, rawInst) =>
      activeInstruction(
        asInstruction(rawTab) ?? rawInst,
        permissions,
        (agent.parentId ?? null) !== null,
      ),
    guarded: childDirty,
    locked: pending,
    childDirty,
    defaultTab: available[0]?.id ?? 'overview',
  });
  const files = useAgentFiles(agentId, nav.tab === 'files');

  useEffect(() => {
    settleNavigationRef.current = () => nav.blocker.reset?.();
  }, [nav.blocker, settleNavigationRef]);

  if (available.length === 0) return null;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-5">
      <PageTopbar>
        <Tabs
          value={nav.optimisticTab}
          onValueChange={(next, details) => {
            if (next === nav.optimisticTab || pending) details?.cancel();
            else nav.setTab(next as TabId);
          }}
        >
          <TabsList variant="line" aria-label="专家任务">
            {available.map((item) => (
              <TabsTrigger key={item.id} value={item.id}>
                {item.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </PageTopbar>
      <PageBody className="-mx-4 gap-5 px-4 pt-2">
        <AgentSharedTabBody
          tab={nav.tab}
          agentId={agentId}
          agent={agent}
          config={null}
          permissions={permissions}
          canViewRuns={canViewRuns}
          nav={nav}
          files={files}
          readonlyFiles
          onChildDirty={setChildDirty}
          onChildPending={setChildPending}
        />
      </PageBody>
      <ConfirmDialog
        open={nav.blocker.status === 'blocked'}
        onClose={() => nav.blocker.reset?.()}
        title={
          pending
            ? '当前操作尚未完成'
            : nav.blockedTabSwitch
              ? childDirty
                ? '放弃未保存的修改并切换？'
                : '当前操作尚未完成'
              : '放弃未保存的更改？'
        }
        description={
          pending
            ? nav.blockedTabSwitch
              ? '当前请求还在进行，请等待完成后再切换任务。'
              : '当前请求还在进行，请等待完成后再离开。'
            : nav.blockedTabSwitch
              ? '当前记忆、规则或输出风格还有未保存的内容，切换任务后会丢失。'
              : '当前专家的记忆、规则或输出风格还有未保存的修改，离开后会丢失。'
        }
        confirmLabel={nav.blockedTabSwitch && childDirty ? '放弃并切换' : '放弃并离开'}
        confirmDisabled={pending}
        onConfirm={async () => {
          if (!pending) nav.blocker.proceed?.();
        }}
      />
    </div>
  );
}
