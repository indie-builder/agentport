import type { OutputRef } from '@agentport/shared';
import * as RS from '@ui-sdk/react/resizable';
import { type ReactNode, type RefObject, useRef } from 'react';

import { ConversationOutputs, type OutputSelection } from '../../components/chat/conversation-outputs.js';
import { Sheet, SheetContent, SheetTitle } from '../../components/ui/sheet.js';
import { useChatStore } from '../../lib/chat-store.js';
import { cn } from '../../lib/cn.js';

export function ChatWorkspaceLayout(p: {
  desktop: boolean;
  wide: boolean;
  historyOpen: boolean;
  setHistoryOpen: (open: boolean) => void;
  historyCollapsed: boolean;
  savedHistorySize: RS.ResizableSize;
  historyPanels: ReturnType<typeof RS.createResizableController>;
  onHistoryLayoutCommit: (sizePercent: number) => void;
  onHistoryCollapsedChange: (collapsed: boolean) => void;
  workspaceOpen: boolean;
  setWorkspaceOpen: (open: boolean) => void;
  workspaceToggleRef: RefObject<HTMLButtonElement | null>;
  composerRef: RefObject<HTMLTextAreaElement | null>;
  conversationId: string | null;
  dataDomainRestricted?: boolean;
  output: OutputSelection | null;
  onSelectOutput: (s: OutputSelection) => void;
  renderHistory: (inSheet: boolean) => ReactNode;
  column: ReactNode;
}) {
  const workspaceFeedbackRef = useRef(false);
  const handleInlineFeedback = (ref: OutputRef) => {
    useChatStore.getState().setOutputRef(ref);
    p.composerRef.current?.focus();
  };
  const handleSheetFeedback = (ref: OutputRef) => {
    useChatStore.getState().setOutputRef(ref);
    workspaceFeedbackRef.current = true;
    p.setWorkspaceOpen(false);
  };

  return (
    <>
      <Sheet side="left" open={p.historyOpen && !p.desktop} onOpenChange={p.setHistoryOpen}>
        <SheetContent showCloseButton={false} aria-describedby={undefined} className="w-73.5! max-w-full! gap-5 p-0">
          <SheetTitle className="sr-only">会话历史</SheetTitle>
          {p.renderHistory(true)}
        </SheetContent>
      </Sheet>
      <Sheet
        side="right"
        open={p.workspaceOpen && !p.wide}
        onOpenChange={(open) => {
          workspaceFeedbackRef.current = false;
          if (!open) p.workspaceToggleRef.current?.focus();
          p.setWorkspaceOpen(open);
        }}
      >
        <SheetContent
          aria-describedby={undefined}
          finalFocus={() => (workspaceFeedbackRef.current ? p.composerRef.current : p.workspaceToggleRef.current)}
          className="w-100! max-w-full! gap-0 p-0"
        >
          <SheetTitle className="sr-only">会话成果</SheetTitle>
          <ConversationOutputs
            inline={false}
            conversationId={p.conversationId}
            dataDomainRestricted={Boolean(p.dataDomainRestricted)}
            selection={p.output}
            onSelect={p.onSelectOutput}
            onFeedback={handleSheetFeedback}
          />
        </SheetContent>
      </Sheet>
      {p.desktop ? (
        <RS.Resizable
          orientation="horizontal"
          controller={p.historyPanels}
          className="min-h-0 w-full"
          onLayoutCommit={(next, details) => {
            if ((details.reason === 'drag' || details.reason === 'step-key') && next[0])
              p.onHistoryLayoutCommit(next[0]);
          }}
          onLayoutChange={(next) => {
            p.onHistoryCollapsedChange(next[0] === 0);
          }}
        >
          <RS.ResizablePanel
            id="history"
            defaultSize={p.historyCollapsed ? 0 : p.savedHistorySize}
            minSize="200px"
            maxSize="360px"
            collapsible
          >
            {!p.historyCollapsed && (
              <aside
                id="chat-history"
                className="flex h-full min-w-0 flex-col gap-3 overflow-hidden bg-surface"
                aria-label="会话历史"
              >
                {p.renderHistory(false)}
              </aside>
            )}
          </RS.ResizablePanel>
          <RS.ResizableHandle
            disabled={p.historyCollapsed}
            className={p.historyCollapsed ? 'hidden' : 'w-px border-r'}
            aria-label="调整会话列表宽度"
          />
          <RS.ResizablePanel id="chat" minSize={p.wide && p.workspaceOpen ? '800px' : '400px'}>
            <div className="flex h-full min-h-0">
              <div className="relative min-w-0 flex-1">{p.column}</div>
              {p.wide && (
                <div
                  inert={!p.workspaceOpen}
                  aria-hidden={!p.workspaceOpen}
                  className={cn(
                    'h-full shrink-0 overflow-hidden transition-[width] duration-[160ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none',
                    p.workspaceOpen ? 'w-[400px]' : 'w-0',
                  )}
                >
                  <ConversationOutputs
                    inline
                    conversationId={p.conversationId}
                    dataDomainRestricted={Boolean(p.dataDomainRestricted)}
                    selection={p.output}
                    onSelect={p.onSelectOutput}
                    onFeedback={handleInlineFeedback}
                  />
                </div>
              )}
            </div>
          </RS.ResizablePanel>
        </RS.Resizable>
      ) : (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">{p.column}</div>
      )}
    </>
  );
}
