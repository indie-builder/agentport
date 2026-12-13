/// <reference types="bun" />
import { beforeEach, describe, expect, test } from 'bun:test';

import { ATTACHMENT_LIMITS } from '@agentport/shared';

import {
  extractClipboardFiles,
  normalizeClipboardFile,
  resolveComposerSubmitMode,
  shouldAutoFlushQueuedMessage,
  validateAttachmentFiles,
} from '../src/lib/chat-steering.js';
import { useChatStore } from '../src/lib/chat-store.js';

describe('chat steering & composer queue rules', () => {
  beforeEach(() => {
    useChatStore.getState().reset();
  });

  test('resolveComposerSubmitMode distinguishes idle send, running queue, Alt+Enter steer, and locked fallback', () => {
    expect(
      resolveComposerSubmitMode({ running: false, hasRunId: false, altKey: false, allowQueue: true, hasSteer: false }),
    ).toBe('send');
    expect(
      resolveComposerSubmitMode({ running: false, hasRunId: false, altKey: true, allowQueue: true, hasSteer: true }),
    ).toBe('send');
    expect(
      resolveComposerSubmitMode({ running: true, hasRunId: true, altKey: false, allowQueue: true, hasSteer: true }),
    ).toBe('queue');
    expect(
      resolveComposerSubmitMode({ running: true, hasRunId: true, altKey: true, allowQueue: true, hasSteer: true }),
    ).toBe('steer');
    expect(
      resolveComposerSubmitMode({ running: true, hasRunId: false, altKey: true, allowQueue: true, hasSteer: true }),
    ).toBe('queue');
    expect(
      resolveComposerSubmitMode({ running: true, hasRunId: true, altKey: true, allowQueue: false, hasSteer: false }),
    ).toBe('blocked');
  });

  test('useChatStore manages FIFO queued messages and clears queue when switching conversation', () => {
    const store = useChatStore.getState();
    const f1 = new File(['hello'], 'notes.txt', { type: 'text/plain' });

    const q1 = store.enqueueMessage({ text: '第一条排队消息', attachments: [f1], outputRef: null });
    const q2 = store.enqueueMessage({
      text: '第二条排队消息',
      attachments: [],
      outputRef: { runId: 'run_1', path: 'report.md' },
    });
    expect(useChatStore.getState().queuedMessages.map((m) => m.id)).toEqual([q1.id, q2.id]);

    const taken = useChatStore.getState().takeQueuedMessage(q2.id);
    expect(taken?.text).toBe('第二条排队消息');
    expect(taken?.outputRef).toEqual({ runId: 'run_1', path: 'report.md' });
    expect(useChatStore.getState().queuedMessages.map((m) => m.id)).toEqual([q1.id]);

    useChatStore.getState().prependQueuedMessage(q2);
    expect(useChatStore.getState().queuedMessages.map((m) => m.id)).toEqual([q2.id, q1.id]);

    const shifted = useChatStore.getState().shiftQueuedMessage();
    expect(shifted?.id).toBe(q2.id);
    expect(useChatStore.getState().queuedMessages.map((m) => m.id)).toEqual([q1.id]);

    useChatStore.getState().removeQueuedMessage(q1.id);
    expect(useChatStore.getState().queuedMessages).toHaveLength(0);

    useChatStore.getState().enqueueMessage({ text: '切会话前遗留', attachments: [], outputRef: null });
    useChatStore.getState().resetConversation('conv_next');
    expect(useChatStore.getState().queuedMessages).toHaveLength(0);
  });

  test('shouldAutoFlushQueuedMessage auto-sends only after succeeded run returns to idle on hydrated conversation', () => {
    const base = {
      phaseKind: 'idle',
      queuedCount: 1,
      lastTerminalStatus: 'succeeded' as const,
      conversationId: 'conv_1',
      hydratedConversationId: 'conv_1',
      agentId: 'agent_1',
    };
    expect(shouldAutoFlushQueuedMessage(base)).toBe(true);
    expect(shouldAutoFlushQueuedMessage({ ...base, phaseKind: 'streaming' })).toBe(false);
    expect(shouldAutoFlushQueuedMessage({ ...base, queuedCount: 0 })).toBe(false);
    expect(shouldAutoFlushQueuedMessage({ ...base, lastTerminalStatus: 'cancelled' })).toBe(false);
    expect(shouldAutoFlushQueuedMessage({ ...base, lastTerminalStatus: 'failed' })).toBe(false);
    expect(shouldAutoFlushQueuedMessage({ ...base, lastTerminalStatus: 'timeout' })).toBe(false);
    expect(shouldAutoFlushQueuedMessage({ ...base, lastTerminalStatus: null })).toBe(false);
    expect(shouldAutoFlushQueuedMessage({ ...base, hydratedConversationId: 'conv_other' })).toBe(false);
    expect(shouldAutoFlushQueuedMessage({ ...base, agentId: null })).toBe(false);
  });

  test('validateAttachmentFiles enforces type, count, single-file size, and total size limits', () => {
    const txt = new File(['abc'], 'a.txt', { type: 'text/plain' });
    const png = new File([new Uint8Array(64)], 'shot.png', { type: 'image/png' });
    const ok = validateAttachmentFiles([], [txt, png]);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.files).toHaveLength(2);

    const badType = validateAttachmentFiles([], [new File(['x'], 'malware.exe', { type: 'application/octet-stream' })]);
    expect(badType.ok).toBe(false);

    const tooLargeText = new File([new Uint8Array(ATTACHMENT_LIMITS.textBytes + 1)], 'big.txt', { type: 'text/plain' });
    const badSize = validateAttachmentFiles([], [tooLargeText]);
    expect(badSize.ok).toBe(false);

    const many = Array.from({ length: ATTACHMENT_LIMITS.count }, (_, i) => new File(['1'], `f${i}.txt`));
    const badCount = validateAttachmentFiles(many, [txt]);
    expect(badCount.ok).toBe(false);
  });

  test('extractClipboardFiles normalizes pasted screenshots and ignores plain-text clipboard items', () => {
    const screenshot = new File([new Uint8Array(16)], 'image.png', { type: 'image/png' });
    const namedDoc = new File(['{"a":1}'], 'payload.json', { type: 'application/json' });

    const normalized = normalizeClipboardFile(screenshot, 0, 1700000000000);
    expect(normalized.name).toBe('pasted-image-1700000000000-1.png');
    expect(normalizeClipboardFile(namedDoc, 1, 1700000000000)).toBe(namedDoc);

    const extracted = extractClipboardFiles(
      {
        items: [
          { kind: 'string', getAsFile: () => null },
          { kind: 'file', getAsFile: () => screenshot },
          { kind: 'file', getAsFile: () => namedDoc },
        ],
      },
      1700000000000,
    );
    expect(extracted.map((f) => f.name)).toEqual(['pasted-image-1700000000000-1.png', 'payload.json']);

    expect(extractClipboardFiles({ items: [{ kind: 'string', getAsFile: () => null }] })).toEqual([]);
  });
});
