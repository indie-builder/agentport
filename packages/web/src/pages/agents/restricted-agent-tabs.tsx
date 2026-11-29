import type { AgentSummary, PermissionId } from '@agentport/shared';
import { type RefObject, useEffect, useState } from 'react';
import { AgentOverview } from '../../components/agent/agent-overview.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { MemoryPanel } from '../../components/memory/memory-panel.js';
import { PageBody, PageTopbar } from '../../components/page.js';
import { Tabs, TabsList, TabsTrigger } from '../../components/ui/tabs.js';
import { hasAnyGrant } from '../../lib/access.js';
import { agentTabs as tabItems } from '../../lib/detail-tabs.js';
import { useAgentFiles } from '../../lib/queries.js';
import { AgentInstructions } from './agent-instructions.js';
import { AgentFilesTab } from './editor/files-tab.js';
import { useAgentTabNavigation } from './editor/use-agent-tabs.js';
import {
  activeInstruction,
  asInstruction,
  canOpenTab,
  normalizeTab,
  type TabId,
} from './shared.js';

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

  const permittedTab = (value: unknown): TabId => {
    const requested = normalizeTab(value);
    return available.some((item) => item.id === requested)
      ? (requested as TabId)
      : (available[0]?.id ?? 'overview');
  };
  const isSubAgent = (agent.parentId ?? null) !== null;
  const nav = useAgentTabNavigation({
    agentId,
    resolveTab: permittedTab,
    resolveInstruction: (rawTab, rawInst) =>
      activeInstruction(asInstruction(rawTab) ?? rawInst, permissions, isSubAgent),
    guarded: childDirty,
    locked: pending,
    childDirty,
    defaultTab: available[0]?.id ?? 'overview',
  });
  const tab = nav.tab;
  const instruction = nav.instruction;
  const files = useAgentFiles(agentId, tab === 'files');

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
        {tab === 'overview' ? (
          <AgentOverview
            agentId={agentId}
            agent={agent}
            config={null}
            permissions={permissions}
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
              onDirtyChange={setChildDirty}
              onPendingChange={setChildPending}
            />
          </div>
        ) : null}
        {tab === 'instructions' && instruction ? (
          <AgentInstructions
            agentId={agentId}
            permissions={permissions}
            instruction={instruction}
            isSubAgent={isSubAgent}
            onInstructionChange={(next) => nav.confirmChildSwitch({ instruction: next })}
            onDirtyChange={setChildDirty}
            onPendingChange={setChildPending}
          />
        ) : null}
        {tab === 'files' ? (
          <AgentFilesTab
            files={files}
            activeFile={nav.search.file}
            onFileChange={(file) => nav.navigateSearch({ file })}
            readonlyMode
          />
        ) : null}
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
