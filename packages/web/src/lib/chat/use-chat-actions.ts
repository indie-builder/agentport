import { attachmentMimeForFilename, type ChatRequest } from '@agentport/shared';
import { api, type ChatAccepted, type ChatAttachmentInput, errorMessage } from '../api.js';
import { readFileBase64 } from '../browser-files.js';
import { attachmentDownloadUrl, type ChatItem, type HistorySnapshot } from '../chat-state.js';
import { useChatStore } from '../chat-store.js';
import { chatKeys } from '../queries.js';
import { toastError } from '../toast.js';
import { trimHistoryPrefix } from './stream-recovery.js';
import {
  type ChatSession,
  dispatchPhase,
  type RegenerateSnapshot,
  replaceLastUser,
  restoreRegenerateSnapshot,
} from './stream-runtime.js';

export function useChatActions(
  session: ChatSession,
  agentId: string | null,
  onAccepted: (accepted: ChatAccepted, text: string) => void,
  historyPrefix: HistorySnapshot | null,
  openStream: (accepted: ChatAccepted, generation: number, attempt?: number) => void,
) {
  const beginSubmission = (nextItems: ChatItem[]) => {
    const store = useChatStore.getState();
    const generation = ++session.generation;
    session.replayTruncated = false;
    store.setLastRun(null);
    store.setLastRunId(null);
    session.baseItems = nextItems;
    store.setItems(nextItems);
    session.startedAt = Date.now();
    dispatchPhase({ type: 'submit', startedAt: session.startedAt });
    return { generation, owns: () => session.mounted && session.generation === generation };
  };

  const acceptRun = (
    accepted: ChatAccepted,
    generation: number,
    attachments?: ChatAccepted['attachments'],
  ): void => {
    const store = useChatStore.getState();
    const basePrompt = session.baseItems.findLast((item) => item.kind === 'user');
    if (basePrompt?.kind === 'user') {
      const serverAttachments = attachments?.map(({ id, filename, mimeType, size }) => ({
        id,
        filename,
        mimeType,
        size,
        downloadUrl: attachmentDownloadUrl(accepted.conversationId, id),
      }));
      const prompt: ChatItem = {
        ...basePrompt,
        runId: accepted.runId,
        ...(serverAttachments ? { attachments: serverAttachments } : {}),
      };
      session.baseItems = replaceLastUser(session.baseItems, prompt);
      store.setItems((prev) => replaceLastUser(prev, prompt));
    }
    store.setLastRunId(accepted.runId);
    session.hydratedRef.current = accepted.conversationId;
    dispatchPhase({ type: 'accept', runId: accepted.runId, startedAt: session.startedAt });
    void session.client.invalidateQueries({ queryKey: chatKeys.conversations() });
    openStream(accepted, generation);
  };

  const send = async (text?: string, action?: ChatRequest['openuiAction']): Promise<void> => {
    const store = useChatStore.getState();
    const { input, items, phase, conversationId } = store;
    const outputRef = text === undefined ? store.outputRef : null;
    const attachments = text === undefined ? store.pendingAttachments : [];
    const body = (text ?? input).trim();
    if (!session.mounted || (!body && attachments.length === 0) || phase.kind !== 'idle') return;
    if (
      conversationId !== null &&
      (session.hydratedRef.current !== conversationId || agentId === null)
    )
      return;
    session.regenerateSnapshot = null;
    session.setRegenerating(false);
    if (text === undefined) store.setInput('', false);
    const optimistic = attachments.map((file) => ({
      filename: file.name,
      mimeType: file.type || attachmentMimeForFilename(file.name) || 'application/octet-stream',
      size: file.size,
    }));
    const { generation, owns } = beginSubmission([
      ...items,
      { kind: 'user', text: body, ...(optimistic.length > 0 ? { attachments: optimistic } : {}) },
    ]);
    try {
      const payload: ChatAttachmentInput[] = await Promise.all(
        attachments.map(async (f) => ({ filename: f.name, dataBase64: await readFileBase64(f) })),
      );
      if (!owns()) return;
      const accepted = await api.sendChat({
        ...(agentId === null ? {} : { agentId }),
        message: body,
        ...(conversationId ? { conversationId } : {}),
        ...(action ? { openuiAction: action } : {}),
        ...(payload.length > 0 ? { attachments: payload } : {}),
        ...(outputRef ? { output: outputRef } : {}),
      });
      if (!owns()) return;
      if (text === undefined && useChatStore.getState().input === '') {
        store.clearDraft(conversationId, input);
      }
      store.setConversationId(accepted.conversationId);
      if (outputRef && useChatStore.getState().outputRef === outputRef) store.setOutputRef(null);
      if (attachments.length > 0 && useChatStore.getState().pendingAttachments === attachments) {
        store.setPendingAttachments([]);
      }
      acceptRun(accepted, generation, accepted.attachments);
      onAccepted(accepted, body);
    } catch (error) {
      if (!owns()) return;
      const latest = useChatStore.getState();
      dispatchPhase({ type: 'finish' });
      if (text === undefined && latest.input === '') latest.setInput(input);
      store.setItems([...items, { kind: 'notice', tone: 'error', text: errorMessage(error) }]);
      toastError(error);
    }
  };

  const regenerate = async (): Promise<void> => {
    const store = useChatStore.getState();
    const { items, phase, conversationId } = store;
    if (
      !session.mounted ||
      conversationId === null ||
      phase.kind !== 'idle' ||
      session.hydratedRef.current !== conversationId ||
      agentId === null
    )
      return;
    const lastUserIndex = items.findLastIndex((item) => item.kind === 'user');
    if (lastUserIndex < 0) return;
    const snapshot: RegenerateSnapshot = {
      generation: session.generation + 1,
      items,
      lastRun: store.lastRun,
      lastRunId: store.lastRunId,
      historyPrefix,
    };
    session.regenerateSnapshot = snapshot;
    session.setRegenerating(true);
    const { generation, owns } = beginSubmission(items.slice(0, lastUserIndex + 1));
    if (historyPrefix?.conversationId === conversationId && historyPrefix.count > lastUserIndex) {
      session.setHistoryPrefix(trimHistoryPrefix(historyPrefix));
    }
    try {
      const accepted = await api.regenerate(conversationId);
      if (!owns()) return;
      session.regenerateSnapshot = { ...snapshot, runId: accepted.runId };
      acceptRun(accepted, generation);
    } catch (error) {
      if (!owns()) return;
      session.regenerateSnapshot = null;
      session.setRegenerating(false);
      restoreRegenerateSnapshot(session, snapshot);
      void session.client.invalidateQueries({ queryKey: chatKeys.conversation(conversationId) });
      toastError(error);
    }
  };

  return { send, regenerate };
}
