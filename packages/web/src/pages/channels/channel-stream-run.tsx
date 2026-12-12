import { memo, type ReactNode, useMemo, useRef } from 'react';

import { MessagePart } from '../../components/chat/chat-thread/message-part.js';
import { TodoProgress } from '../../components/chat/chat-thread/parts.js';
import * as TR from '../../components/chat/chat-thread/trace.js';
import * as MS from '../../components/ui/message-scroller.js';
import { Message, MessageContent, MessageGroup } from '../../components/ui/message.js';
import type { ChannelApproval } from '../../lib/api.js';
import { useChannelStreamStore } from '../../lib/channel-stream-store.js';
import { type ChatItem, latestTopLevelTodos } from '../../lib/chat-state.js';
import { cn } from '../../lib/cn.js';
import { ChannelRunControls } from './channel-run-sheet.js';

const EMPTY_TOOL_CTX: TR.ToolCtx = { approvalHosts: new Map(), liveRunId: null };
const WAITING_NOTICE: Exclude<ChatItem, { kind: 'tool' }> = { kind: 'notice', tone: 'muted', text: '等待回复…' };
const DONE_NOTICE: Exclude<ChatItem, { kind: 'tool' }> = { kind: 'notice', tone: 'muted', text: '运行已结束' };

export type StreamRunCtx = {
  channelId: string;
  renderAgentHeader: (agentId: string) => ReactNode;
  canAnswerFor: (rid: string) => boolean;
  canHandoffFrom: (agentId: string) => boolean;
  pendingApprovals: readonly ChannelApproval[];
  onOpenRun: (rid: string, el: HTMLElement) => void;
  onHandoff: (runId: string, sourceAgentId: string) => void;
};

export const ChannelStreamRun = memo(function ChannelStreamRun({
  runId,
  ctx,
  hasPriorItems,
}: {
  runId: string;
  ctx: StreamRunCtx;
  hasPriorItems: boolean;
}) {
  const stream = useChannelStreamStore((s) => s.streams[runId]);
  const prevTools = useRef<TR.ToolItem[]>([]);
  const items = stream?.items;
  const tools = useMemo(
    () => (items ? (prevTools.current = TR.stableTools(items, prevTools.current)) : TR.NO_KIDS),
    [items],
  );
  const structure = useMemo(() => TR.buildStructure(tools), [tools]);
  if (!stream) return null;
  const active = stream.status === 'running';
  const turnTodos = latestTopLevelTodos(stream.items);
  const foldableRoots = TR.foldableToolRoots(stream.items, structure, EMPTY_TOOL_CTX);
  const foldableIds = new Set(foldableRoots.map((t) => t.toolUseId));
  const firstFoldableIdx = stream.items.findIndex(
    (it) => it.kind === 'tool' && !structure.root.has(it.toolUseId) && foldableIds.has(it.toolUseId),
  );

  return (
    <MS.MessageScrollerItem messageId={`${runId}:anchor`}>
      <div className={cn('group/turn message-fade-up', hasPriorItems && 'pt-2')}>
        <Message align="start" size="base">
          <MessageContent gap="lg" className="min-w-0 max-w-full [overflow-wrap:anywhere]">
            <span className="sr-only">助手</span>
            <MessageGroup gap="lg" className="min-w-0">
              <div className="flex min-w-0 flex-col gap-1.5">
                {ctx.renderAgentHeader(stream.agentId)}
                {stream.items.length === 0 && (
                  <MessagePart item={active ? WAITING_NOTICE : DONE_NOTICE} openUi={false} streaming={false} />
                )}
                <ChannelRunControls
                  cid={ctx.channelId}
                  rid={runId}
                  active={active}
                  canAnswer={ctx.canAnswerFor(runId)}
                  canHandoff={!active && ctx.canHandoffFrom(stream.agentId)}
                  approvals={ctx.pendingApprovals}
                  onOpen={ctx.onOpenRun}
                  onHandoff={() => ctx.onHandoff(runId, stream.agentId)}
                />
              </div>
              {stream.items.map((item, idx) => {
                if (item.kind === 'tool') {
                  if (structure.root.has(item.toolUseId)) return null;
                  if (foldableIds.has(item.toolUseId)) {
                    if (idx !== firstFoldableIdx) return null;
                    return (
                      <TR.TurnTrace
                        key={`trace-${runId}`}
                        roots={foldableRoots}
                        kids={structure.kids}
                        ctx={EMPTY_TOOL_CTX}
                        live={active}
                      />
                    );
                  }
                  return (
                    <TR.ToolGroup
                      key={item.toolUseId}
                      tool={item}
                      kids={structure.kids.get(item.toolUseId) ?? TR.NO_KIDS}
                      ctx={EMPTY_TOOL_CTX}
                    />
                  );
                }
                return <MessagePart key={item.id ?? `${runId}:${idx}`} item={item} openUi={false} streaming={active} />;
              })}
            </MessageGroup>
            {turnTodos && <TodoProgress todos={turnTodos} />}
          </MessageContent>
        </Message>
      </div>
    </MS.MessageScrollerItem>
  );
});
