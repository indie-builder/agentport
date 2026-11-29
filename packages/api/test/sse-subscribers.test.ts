import { afterAll, describe, expect, it } from 'bun:test';
import { RedisClient } from 'bun';
import {
  closeProducer,
  configureQueueProducer,
  publishRun,
  subscribeRun,
} from '../src/queue/producer.js';
import { eventFollowerCount, infraReady, testConfig, unique, waitFor } from './helpers.js';

const ready = await infraReady;
configureQueueProducer(testConfig().REDIS_URL);

describe.skipIf(!ready)('run subscribers', () => {
  afterAll(async () => {
    await closeProducer();
  });

  it('keeps pushing to the remaining subscriber after the other closes', async () => {
    const runId = unique('sse-run');
    const types: string[] = [];
    const first = await subscribeRun(runId, () => undefined);
    const second = await subscribeRun(runId, (event) => {
      types.push(event.type);
    });

    first.close();
    await Bun.sleep(100);
    await publishRun(runId, { type: 'text_delta', text: 'still here' });

    expect(await waitFor(() => types.length > 0)).toBe(true);
    expect(types).toEqual(['text_delta']);

    second.close();
  });

  it('delivers each event once during live follow', async () => {
    const runId = unique('sse-run');
    const texts: string[] = [];
    const sub = await subscribeRun(runId, (event) => {
      if (event.type === 'text_delta') texts.push(event.text);
    });

    await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        publishRun(runId, { type: 'text_delta', text: `t${i}` }),
      ),
    );
    await waitFor(() => texts.length === 50);
    await Bun.sleep(200);

    expect(texts).toHaveLength(50);
    expect(new Set(texts).size).toBe(50);
    sub.close();
  });

  it('does not disconnect a live subscriber when a stale one closes', async () => {
    const runId = unique('sse-run');
    const types: string[] = [];
    const probe = new RedisClient(testConfig().REDIS_URL);

    try {
      const stale = await subscribeRun(runId, () => undefined);
      await closeProducer();
      const live = await subscribeRun(runId, (event) => {
        types.push(event.type);
      });

      stale.close();
      await Bun.sleep(100);
      await publishRun(runId, { type: 'text_delta', text: 'still here' });
      expect(await waitFor(() => types.length > 0)).toBe(true);

      live.close();
      expect(await waitFor(async () => (await eventFollowerCount(probe, runId)) === 0)).toBe(true);
    } finally {
      probe.close();
    }
  });

  it('follows events added while the blocking read is between calls', async () => {
    const runId = unique('sse-run');
    const probe = new RedisClient(testConfig().REDIS_URL);
    const types: string[] = [];
    const sub = await subscribeRun(runId, (event) => {
      types.push(event.type);
    });
    try {
      expect(await waitFor(async () => (await eventFollowerCount(probe, runId)) === 1)).toBe(true);

      await publishRun(runId, { type: 'text_delta', text: 'a' });
      await publishRun(runId, { type: 'text_delta', text: 'b' });
      expect(await waitFor(() => types.length === 2)).toBe(true);
    } finally {
      sub.close();
      probe.close();
    }
  });

  it('resumes from the last seen id after the follower connection drops', async () => {
    const runId = unique('sse-run');
    const probe = new RedisClient(testConfig().REDIS_URL);
    const texts: string[] = [];
    const sub = await subscribeRun(runId, (event) => {
      if (event.type === 'text_delta') texts.push(event.text);
    });
    try {
      await publishRun(runId, { type: 'text_delta', text: 'before' });
      expect(await waitFor(() => texts.includes('before'))).toBe(true);

      expect(await waitFor(async () => (await eventFollowerCount(probe, runId)) === 1)).toBe(true);
      const list = String(await probe.client('LIST'));
      const line = list.split('\n').find((entry) => entry.includes(`name=run-events:${runId}`));
      const clientId = line?.match(/\bid=(\d+)/)?.[1];
      expect(clientId).toBeDefined();
      if (!clientId) throw new Error('expected follower client id');
      await probe.client('KILL', 'ID', clientId);

      await publishRun(runId, { type: 'text_delta', text: 'after' });
      expect(await waitFor(() => texts.includes('after'))).toBe(true);
      expect(texts).toEqual(['before', 'after']);
    } finally {
      sub.close();
      probe.close();
    }
  });

  it('applies callback backpressure instead of buffering pending events', async () => {
    const runId = unique('sse-run');
    const seen: string[] = [];
    let active = 0;
    let overlap = false;
    const sub = await subscribeRun(runId, async (event) => {
      active += 1;
      if (active > 1) overlap = true;
      await Bun.sleep(20);
      if (event.type === 'text_delta') seen.push(event.text);
      active -= 1;
    });
    try {
      await publishRun(runId, { type: 'text_delta', text: 'a' });
      await publishRun(runId, { type: 'text_delta', text: 'b' });
      expect(await waitFor(() => seen.length === 2)).toBe(true);
      expect(seen).toEqual(['a', 'b']);
      expect(overlap).toBe(false);
    } finally {
      sub.close();
    }
  });

  it('closeProducer interrupts a blocked follower promptly', async () => {
    const runId = unique('sse-run');
    const probe = new RedisClient(testConfig().REDIS_URL);
    await subscribeRun(runId, () => undefined);
    await waitFor(async () => (await eventFollowerCount(probe, runId)) === 1);
    const started = Date.now();
    await closeProducer();
    expect(Date.now() - started).toBeLessThan(2_000);
    probe.close();
  });
});
