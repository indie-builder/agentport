import { describe, expect, test } from 'bun:test';

import * as S from '@agentport/shared';

import {
  buildSupervisorFallbackFrame,
  capMarked,
  capUtf8,
  RUNNER_OUTPUT_MAX_BYTES,
  serializeChatEventLines,
  serializeSupervisorOutputLines,
  SUPERVISOR_ENVELOPE_RESERVE_BYTES,
  wrapRunnerEventLine,
} from '../src/framing.js';
import { enforcePluginOutputCap } from '../src/native-plugins.js';
import { pumpNdjson, pumpStream } from '../src/ndjson.js';

describe('ndjson stream pumping', () => {
  test('propagates stream I/O errors to onError instead of swallowing them', async () => {
    const errors: unknown[] = [];
    const lines: string[] = [];
    let step = 0;
    const src = new ReadableStream<Uint8Array>({
      pull(controller) {
        step += 1;
        if (step === 1) controller.enqueue(new TextEncoder().encode('{"ok":1}\n'));
        else controller.error(new Error('pipe exploded'));
      },
    });

    const pump = pumpNdjson(src, {
      onLine: (l) => lines.push(l),
      onError: (err) => errors.push(err),
    });
    await pump.done;

    expect(lines).toEqual(['{"ok":1}']);
    expect(errors).toHaveLength(1);
    expect(S.errorText(errors[0])).toContain('pipe exploded');
  });

  test('logs to console.error when no onError callback is given and skips errors after stop()', async () => {
    const origError = console.error;
    const origLog = console.log;
    const loggedErrors: unknown[][] = [];
    const loggedInfo: unknown[][] = [];
    console.error = (...args: unknown[]) => loggedErrors.push(args);
    console.log = (...args: unknown[]) => loggedInfo.push(args);

    try {
      const failing = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error('unexpected eio'));
        },
      });
      await pumpStream(failing, () => {}).done;
      expect(loggedErrors).toHaveLength(1);
      expect(String(loggedErrors[0]?.[1])).toContain('unexpected eio');
      expect(loggedInfo).toHaveLength(0);

      let called = false;
      const stoppedSrc = new ReadableStream<Uint8Array>({
        pull() {
          return Promise.reject(new Error('post-cancel read error'));
        },
      });
      const p = pumpStream(
        stoppedSrc,
        () => {},
        undefined,
        () => {
          called = true;
        },
      );
      p.stop();
      await p.done;
      expect(called).toBe(false);
    } finally {
      console.error = origError;
      console.log = origLog;
    }
  });

  test('enforces maxBytes on incoming NDJSON lines and recovers on the next line', async () => {
    const lines: string[] = [];
    const overflows: number[] = [];
    const src = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder();
        controller.enqueue(enc.encode('{"a":1}\n'));
        controller.enqueue(enc.encode(`{"big":"${'x'.repeat(120)}"}\n`));
        controller.enqueue(enc.encode('{"b":2}\n'));
        controller.close();
      },
    });

    await pumpNdjson(src, {
      maxBytes: 64,
      onLine: (l) => lines.push(l),
      onOverflow: (m) => overflows.push(m),
    }).done;

    expect(overflows).toEqual([64]);
    expect(lines).toEqual(['{"a":1}', '{"b":2}']);
  });
});

describe('framing and byte-cap invariants', () => {
  test('capUtf8 and capMarked respect exact UTF-8 byte limits without corrupting multibyte chars', () => {
    const input = '你好🚀世界hello';
    const res = capUtf8(input, 8);
    expect(res.truncated).toBe(true);
    expect(Buffer.byteLength(res.text, 'utf8')).toBeLessThanOrEqual(8);
    expect(res.text).not.toContain('\uFFFD');

    const marked = capMarked('a'.repeat(100), 32);
    expect(Buffer.byteLength(marked, 'utf8')).toBeLessThanOrEqual(32);
    expect(marked.endsWith('\n…[truncated]')).toBe(true);
  });

  test('assistant_block_stop preserves parentToolUseId across schema and framing', () => {
    const ev: S.ChatEvent = {
      type: 'assistant_block_stop',
      blockIndex: 2,
      parentToolUseId: 'toolu_sub_1',
    };
    const parsed = S.chatEventSchema.parse(ev);
    expect(parsed).toEqual(ev);

    const lines = serializeChatEventLines(ev);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual(ev);
  });

  test('serializeChatEventLines bounds payloads even under 6x JSON escaping and splits text_delta', () => {
    const lineCap = 512;
    const escapedFlood = '\u0001'.repeat(400);

    const warningLines = serializeChatEventLines({ type: 'run_warning', message: escapedFlood }, lineCap);
    expect(warningLines).toHaveLength(1);
    expect(Buffer.byteLength(warningLines[0]!, 'utf8')).toBeLessThanOrEqual(lineCap);
    expect(S.chatEventSchema.parse(JSON.parse(warningLines[0]!)).type).toBe('run_warning');

    const finishedLines = serializeChatEventLines(
      { type: 'run_finished', status: 'failed', failureKind: 'agent', error: escapedFlood },
      lineCap,
    );
    expect(finishedLines).toHaveLength(1);
    expect(Buffer.byteLength(finishedLines[0]!, 'utf8')).toBeLessThanOrEqual(lineCap);
    const parsedFin = S.chatEventSchema.parse(JSON.parse(finishedLines[0]!));
    expect(parsedFin.type).toBe('run_finished');

    const toolResultLines = serializeChatEventLines(
      {
        type: 'tool_result',
        toolUseId: 'tu-1',
        content: 'ok',
        todos: Array.from({ length: 20 }, (_, i) => ({
          content: `task-${i}-${'x'.repeat(20)}`,
          activeForm: `doing-${i}`,
          status: 'pending' as const,
        })),
      },
      lineCap,
    );
    expect(toolResultLines).toHaveLength(1);
    expect(Buffer.byteLength(toolResultLines[0]!, 'utf8')).toBeLessThanOrEqual(lineCap);
    const parsedTool = S.chatEventSchema.parse(JSON.parse(toolResultLines[0]!));
    expect(parsedTool.type).toBe('tool_result');
    if (parsedTool.type === 'tool_result') expect(parsedTool.todos).toBeUndefined();

    const deltaText = `开头${'界'.repeat(300)}结尾`;
    const deltaLines = serializeChatEventLines({ type: 'text_delta', text: deltaText, blockIndex: 0 }, 200);
    expect(deltaLines.length).toBeGreaterThan(1);
    let reassembled = '';
    for (const l of deltaLines) {
      expect(Buffer.byteLength(l, 'utf8')).toBeLessThanOrEqual(200);
      const parsed = S.chatEventSchema.parse(JSON.parse(l));
      expect(parsed.type).toBe('text_delta');
      if (parsed.type === 'text_delta') reassembled += parsed.text;
    }
    expect(reassembled).toBe(deltaText);
  });

  test('supervisor wrapper reserves envelope headroom and rejects oversized frames', () => {
    expect(SUPERVISOR_ENVELOPE_RESERVE_BYTES).toBeGreaterThanOrEqual(16 * 1024);
    expect(RUNNER_OUTPUT_MAX_BYTES).toBe(S.SUPERVISOR_INPUT_MAX_BYTES - SUPERVISOR_ENVELOPE_RESERVE_BYTES);

    const maxValidEvent = JSON.stringify({
      type: 'text_delta',
      text: 'a'.repeat(RUNNER_OUTPUT_MAX_BYTES - 31),
    });
    expect(Buffer.byteLength(maxValidEvent, 'utf8')).toBe(RUNNER_OUTPUT_MAX_BYTES);
    const okWrap = wrapRunnerEventLine('run_12345', maxValidEvent);
    expect(okWrap.ok).toBe(true);
    if (okWrap.ok) {
      expect(Buffer.byteLength(okWrap.line, 'utf8')).toBeLessThanOrEqual(S.SUPERVISOR_INPUT_MAX_BYTES);
      const seen: string[] = [];
      const reader = S.createNdjsonReader({
        maxBytes: S.SUPERVISOR_INPUT_MAX_BYTES,
        onLine: (l) => seen.push(l),
      });
      reader.push(`${okWrap.line}\n`);
      expect(seen).toHaveLength(1);
    }

    const tooBigInner = JSON.stringify({
      type: 'text_delta',
      text: 'a'.repeat(RUNNER_OUTPUT_MAX_BYTES + 100),
    });
    expect(Buffer.byteLength(tooBigInner, 'utf8')).toBeLessThan(S.SUPERVISOR_INPUT_MAX_BYTES);
    const badInner = wrapRunnerEventLine('run_12345', tooBigInner);
    expect(badInner.ok).toBe(false);

    const bigRunIdWrap = wrapRunnerEventLine('r'.repeat(SUPERVISOR_ENVELOPE_RESERVE_BYTES + 512), maxValidEvent);
    expect(bigRunIdWrap.ok).toBe(false);

    const stderrRes = serializeSupervisorOutputLines({ type: 'stderr', runId: 'run_1', text: 'x'.repeat(1000) }, 256);
    expect(stderrRes.ok).toBe(true);
    if (stderrRes.ok) {
      expect(stderrRes.lines.length).toBeGreaterThan(1);
      for (const l of stderrRes.lines) expect(Buffer.byteLength(l, 'utf8')).toBeLessThanOrEqual(256);
    }

    const oversizedEvt = serializeSupervisorOutputLines(
      { type: 'event', runId: 'run_1', event: { type: 'run_warning', message: 'x'.repeat(500) } },
      256,
    );
    expect(oversizedEvt.ok).toBe(false);

    const hugeRunId = '🚀'.repeat(100);
    const oversizeStderr: Extract<S.SupervisorOutput, { type: 'stderr' }> = {
      type: 'stderr',
      runId: hugeRunId,
      text: 'x'.repeat(5_000),
    };
    expect(serializeSupervisorOutputLines(oversizeStderr, 256).ok).toBe(false);
    const stderrFallback = buildSupervisorFallbackFrame(oversizeStderr);
    expect(S.supervisorOutputSchema.safeParse(stderrFallback).success).toBe(true);
    expect(stderrFallback.runId.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(stderrFallback.runId, 'utf8')).toBeLessThanOrEqual(256);
    expect(stderrFallback.runId).not.toContain('\uFFFD');

    const emptyStderrFallback = buildSupervisorFallbackFrame({ type: 'stderr', runId: '', text: 'boom' });
    expect(S.supervisorOutputSchema.safeParse(emptyStderrFallback).success).toBe(true);
    expect(emptyStderrFallback.runId).toBe('unknown');

    const oversizeSettled: Extract<S.SupervisorOutput, { type: 'settled' }> = {
      type: 'settled',
      runId: hugeRunId,
      code: null,
      signal: 'SIGKILL',
      stopped: true,
    };
    expect(serializeSupervisorOutputLines(oversizeSettled, 256).ok).toBe(false);
    const settledFallback = buildSupervisorFallbackFrame(oversizeSettled);
    expect(S.supervisorOutputSchema.safeParse(settledFallback).success).toBe(true);
    expect(settledFallback.runId.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(settledFallback.runId, 'utf8')).toBeLessThanOrEqual(256);
    expect(settledFallback.stopped).toBe(false);
    expect(settledFallback.error).toBe('settled frame exceeded byte limit');

    const emptySettledFallback = buildSupervisorFallbackFrame({
      type: 'settled',
      runId: '',
      code: 1,
      signal: null,
      stopped: false,
      error: 'e'.repeat(5_000),
    });
    expect(S.supervisorOutputSchema.safeParse(emptySettledFallback).success).toBe(true);
    expect(emptySettledFallback.runId).toBe('unknown');
    expect(Buffer.byteLength(emptySettledFallback.error ?? '', 'utf8')).toBeLessThanOrEqual(4_096);
  });

  test('enforcePluginOutputCap returns structured error when serialized JSON reaches 8 MiB limit', () => {
    const ok = enforcePluginOutputCap({ ok: true, installed: [{ pluginId: 'demo@mp', version: '1.0.0' }] });
    expect(ok.ok).toBe(true);

    // 2 MiB of \u0001 raw -> ~12 MiB serialized JSON (> 8 MiB SUPERVISOR_INPUT_MAX_BYTES).
    const oversized = enforcePluginOutputCap({
      ok: true,
      plugin: { pluginId: 'demo@mp', version: '1.0.0' },
      files: [{ path: 'README.md', content: '\u0001'.repeat(2 * 1024 * 1024), executable: false }],
    });
    expect(oversized.ok).toBe(false);
    if (!oversized.ok) {
      expect(oversized.error).toContain('超过');
      expect(Buffer.byteLength(JSON.stringify(oversized), 'utf8')).toBeLessThan(S.SUPERVISOR_INPUT_MAX_BYTES);
    }
  });
});
