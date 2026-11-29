import { useNavigate, useSearch } from '@tanstack/react-router';
import { useEffect, useRef } from 'react';
import type { AgentInstruction, MemoryView } from '../../../lib/detail-tabs.js';
import { useFormBlocker } from '../../../lib/form.js';
import { useOptimisticValue } from '../../../lib/use-optimistic-value.js';
import { asInstruction, type SectionId, type TabId } from '../shared.js';

export function useAgentTabNavigation({
  agentId,
  resolveTab,
  resolveInstruction,
  guarded,
  locked,
  childDirty,
  defaultTab,
}: {
  agentId: string;
  resolveTab: (raw: unknown) => TabId;
  resolveInstruction: (rawTab: unknown, rawInst: unknown) => AgentInstruction | undefined;
  guarded: boolean;
  locked: boolean;
  childDirty: boolean;
  defaultTab: TabId;
}) {
  const navigate = useNavigate({ from: '/agents/$agentId' });
  const search = useSearch({ from: '/_shell/agents/$agentId' });
  const tab = resolveTab(search.tab);
  const instruction = resolveInstruction(search.tab, search.instruction);
  const confirmedChildSwitch = useRef<{
    instruction: AgentInstruction | undefined;
    view: MemoryView | undefined;
  } | null>(null);

  useEffect(() => {
    const legacy = asInstruction(search.tab);
    if (!legacy) return;
    void navigate({
      to: '/agents/$agentId',
      params: { agentId },
      search: (current) => ({ ...current, tab: 'instructions', instruction: legacy }),
      replace: true,
    });
  }, [search.tab, navigate, agentId]);

  const navigateSearch = (next: {
    tab?: TabId | undefined;
    instruction?: AgentInstruction | undefined;
    section?: SectionId | undefined;
    view?: MemoryView | undefined;
    file?: string | undefined;
    usageDays?: 7 | 30 | 90 | undefined;
  }) =>
    navigate({
      to: '/agents/$agentId',
      params: { agentId },
      search: (current) => ({ ...current, ...next }),
      replace: true,
    });

  const [optimisticTab, commitTab, resetTab] = useOptimisticValue(tab);

  const blocker = useFormBlocker(guarded, locked, {
    allowNavigation: ({ current, next }) => {
      if (current.pathname !== next.pathname) return false;
      const currentTab = resolveTab('tab' in current.search ? current.search.tab : defaultTab);
      const nextTab = resolveTab('tab' in next.search ? next.search.tab : defaultTab);
      if (currentTab === nextTab) {
        const ci = 'instruction' in current.search ? current.search.instruction : undefined;
        const ni = 'instruction' in next.search ? next.search.instruction : undefined;
        const cv = 'view' in current.search ? current.search.view : undefined;
        const nv = 'view' in next.search ? next.search.view : undefined;
        if (ci === ni && cv === nv) return true;
        const confirmed = confirmedChildSwitch.current;
        if (confirmed && confirmed.instruction === ni && confirmed.view === nv) return true;
      }
      return !(childDirty || locked);
    },
  });

  const prevChildView = useRef({ instruction, view: search.view });
  if (
    prevChildView.current.instruction !== instruction ||
    prevChildView.current.view !== search.view
  ) {
    prevChildView.current = { instruction, view: search.view };
    confirmedChildSwitch.current = null;
  }

  useEffect(() => {
    if (blocker.status === 'blocked') resetTab();
  }, [blocker.status, resetTab]);

  return {
    search,
    tab,
    instruction,
    optimisticTab,
    setTab: (next: TabId) => commitTab(next, () => navigateSearch({ tab: next })),
    navigateSearch,
    blocker,
    blockedTabSwitch:
      blocker.status === 'blocked' && blocker.current?.pathname === blocker.next?.pathname,
    confirmChildSwitch: (next: {
      instruction?: AgentInstruction | undefined;
      view?: MemoryView | undefined;
    }) => {
      confirmedChildSwitch.current = {
        instruction: next.instruction ?? search.instruction,
        view: next.view ?? search.view,
      };
      void navigateSearch(next);
    },
  };
}
