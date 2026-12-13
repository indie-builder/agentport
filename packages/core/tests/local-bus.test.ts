import { afterEach, describe, expect, test } from 'bun:test';

import { isUnifiedMode, localBus, setUnifiedMode } from '../src/local-bus.js';

afterEach(() => {
  localBus.clear();
  setUnifiedMode(false);
});

describe('localBus (Zero-Hop in-process event bus)', () => {
  test('delivers payloads synchronously to matching channel subscribers and isolates channels', () => {
    const prewarmEvents: string[] = [];
    const userEvents: string[] = [];

    const unsub1 = localBus.subscribe('agentport:chat:prewarm', (p) => prewarmEvents.push(`a:${p}`));
    const unsub2 = localBus.subscribe('agentport:chat:prewarm', (p) => prewarmEvents.push(`b:${p}`));
    const unsubUser = localBus.subscribe('agentport:user:events:usr_1', (p) => userEvents.push(p));

    expect(localBus.publish('agentport:chat:prewarm', '{"agentId":"agt_1"}')).toBe(2);
    expect(localBus.publish('agentport:user:events:usr_1', '{"type":"run_status"}')).toBe(1);
    expect(localBus.publish('agentport:user:events:usr_2', '{"type":"run_status"}')).toBe(0);

    expect(prewarmEvents).toEqual(['a:{"agentId":"agt_1"}', 'b:{"agentId":"agt_1"}']);
    expect(userEvents).toEqual(['{"type":"run_status"}']);

    // Unsubscribe is idempotent and leaves sibling subscribers intact
    unsub1();
    unsub1();
    expect(localBus.publish('agentport:chat:prewarm', '{"agentId":"agt_2"}')).toBe(1);
    expect(prewarmEvents).toEqual(['a:{"agentId":"agt_1"}', 'b:{"agentId":"agt_1"}', 'b:{"agentId":"agt_2"}']);

    unsub2();
    unsubUser();
    expect(localBus.publish('agentport:chat:prewarm', '{"agentId":"agt_3"}')).toBe(0);
  });

  test('isolates throwing listener so sibling subscribers on the same channel still receive the event', () => {
    const received: string[] = [];

    localBus.subscribe('agentport:user:events:usr_err', (payload) => {
      received.push(`first:${payload}`);
    });
    localBus.subscribe('agentport:user:events:usr_err', () => {
      throw new Error('listener boom');
    });
    localBus.subscribe('agentport:user:events:usr_err', (payload) => {
      received.push(`third:${payload}`);
    });

    const delivered = localBus.publish('agentport:user:events:usr_err', '{"type":"approval_pending"}');
    expect(delivered).toBe(2);
    expect(received).toEqual(['first:{"type":"approval_pending"}', 'third:{"type":"approval_pending"}']);
  });

  test('handles self-unsubscription and sibling unsubscription safely during publish', () => {
    const received: string[] = [];
    let unsubSibling: (() => void) | undefined;

    const unsubSelf = localBus.subscribe('ch:dynamic', (payload) => {
      received.push(`self:${payload}`);
      unsubSelf();
      unsubSibling?.();
    });
    unsubSibling = localBus.subscribe('ch:dynamic', (payload) => {
      received.push(`sibling:${payload}`);
    });

    expect(localBus.publish('ch:dynamic', 'msg1')).toBe(1);
    expect(received).toEqual(['self:msg1']);
    expect(localBus.publish('ch:dynamic', 'msg2')).toBe(0);
  });

  test('clear() removes all listeners and unified mode toggles via both helpers and localBus methods', () => {
    const received: string[] = [];
    localBus.subscribe('ch:a', (p) => received.push(p));
    localBus.subscribe('ch:b', (p) => received.push(p));

    localBus.clear();
    expect(localBus.publish('ch:a', '1')).toBe(0);
    expect(localBus.publish('ch:b', '2')).toBe(0);
    expect(received).toEqual([]);

    expect(isUnifiedMode()).toBe(false);
    expect(localBus.isUnifiedMode()).toBe(false);

    setUnifiedMode(true);
    expect(isUnifiedMode()).toBe(true);
    expect(localBus.isUnifiedMode()).toBe(true);

    localBus.setUnifiedMode(false);
    expect(isUnifiedMode()).toBe(false);
    expect(localBus.isUnifiedMode()).toBe(false);
  });
});
