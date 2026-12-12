import { memo, type ReactNode, useCallback } from 'react';

import { MessagePane } from '../../components/chat/chat-thread/message-pane.js';
import type * as CS from '../../lib/channel-state.js';
import type { ChatItem } from '../../lib/chat-state.js';
import { ChannelStreamRun, type StreamRunCtx } from './channel-stream-run.js';

export const ChannelThread = memo(function ChannelThread(p: {
  historyTimeline: CS.HistoryTimeline;
  liveRunIds: readonly string[];
  streamCtx: StreamRunCtx;
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  onLoadOlder: () => void;
  hasOlder: boolean;
  loadingOlder: boolean;
  olderDisabled: boolean;
  welcome: ReactNode;
  running: boolean;
  renderHeader: (item: ChatItem) => ReactNode;
  renderFooter: (item: ChatItem) => ReactNode;
  onVisibleRead: (ids: string[], items: readonly ChatItem[]) => void;
}) {
  const { onVisibleRead, historyTimeline } = p;
  const onVisibleMessageIdsChange = useCallback(
    (ids: string[]) => onVisibleRead(ids, historyTimeline.items),
    [onVisibleRead, historyTimeline.items],
  );
  const hasHistory = historyTimeline.items.length > 0;
  const liveTail =
    p.liveRunIds.length > 0 ? (
      <>
        {p.liveRunIds.map((rid, idx) => (
          <ChannelStreamRun key={rid} runId={rid} ctx={p.streamCtx} hasPriorItems={hasHistory || idx > 0} />
        ))}
      </>
    ) : null;
  return (
    <MessagePane
      items={historyTimeline.items}
      tail={liveTail}
      hasTail={p.liveRunIds.length > 0}
      loading={p.loading}
      error={p.error}
      onRetry={p.onRetry}
      onLoadOlder={p.onLoadOlder}
      hasOlder={p.hasOlder}
      loadingOlder={p.loadingOlder}
      olderDisabled={p.olderDisabled}
      welcome={p.welcome}
      running={p.running}
      streaming={p.running}
      scrollPreviousItemPeek={0}
      renderItemHeader={p.renderHeader}
      renderItemFooter={p.renderFooter}
      onVisibleMessageIdsChange={onVisibleMessageIdsChange}
    />
  );
});
