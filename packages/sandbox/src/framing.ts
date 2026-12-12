import * as S from '@agentport/shared';

export const SUPERVISOR_ENVELOPE_RESERVE_BYTES = 16 * 1024;
export const RUNNER_OUTPUT_MAX_BYTES = S.SUPERVISOR_INPUT_MAX_BYTES - SUPERVISOR_ENVELOPE_RESERVE_BYTES;
const TRUNCATED_MARKER = '\n…[truncated]';
const TRUNCATED_MARKER_BYTES = Buffer.byteLength(TRUNCATED_MARKER, 'utf8');

/** Slice a UTF-8 string so its encoded byte length is at most `maxBytes` without splitting code points. */
export function capUtf8(
  value: string,
  maxBytes: number,
  onTruncate?: (bytes: number, max: number) => void,
): { text: string; truncated: boolean } {
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes <= maxBytes) return { text: value, truncated: false };
  onTruncate?.(bytes, maxBytes);
  if (maxBytes <= 0) return { text: '', truncated: true };
  const buf = Buffer.from(value, 'utf8');
  let end = Math.min(maxBytes, buf.byteLength);
  while (end > 0 && end < buf.byteLength && ((buf[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}

/** Cap a string to at most `maxBytes` UTF-8 bytes, appending a truncation marker within the budget when truncated. */
export function capMarked(value: string, maxBytes: number, onTruncate?: (bytes: number, max: number) => void): string {
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes <= maxBytes) return value;
  if (maxBytes <= TRUNCATED_MARKER_BYTES) return capUtf8(value, maxBytes, onTruncate).text;
  const { text } = capUtf8(value, maxBytes - TRUNCATED_MARKER_BYTES, onTruncate);
  return `${text}${TRUNCATED_MARKER}`;
}

function jsonContentBytes(value: string): number {
  const encoded = JSON.stringify(value);
  return Buffer.byteLength(encoded, 'utf8') - 2;
}

function adjustSurrogateBoundary(text: string, idx: number): number {
  if (idx <= 0 || idx >= text.length) return idx;
  const prev = text.charCodeAt(idx - 1);
  return prev >= 0xd800 && prev <= 0xdbff ? idx - 1 : idx;
}

/** Find the longest valid prefix of `value` whose JSON string body fits within `maxJsonBytes`. */
function sliceToJsonBytes(value: string, maxJsonBytes: number): string {
  if (maxJsonBytes <= 0 || value.length === 0) return '';
  if (jsonContentBytes(value) <= maxJsonBytes) return value;
  let lo = 0;
  let hi = Math.min(value.length, maxJsonBytes);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = value.slice(0, adjustSurrogateBoundary(value, mid));
    if (jsonContentBytes(candidate) <= maxJsonBytes) lo = mid;
    else hi = mid - 1;
  }
  return value.slice(0, adjustSurrogateBoundary(value, lo));
}

function fitTextField<T extends Record<string, unknown>>(
  event: T,
  field: keyof T & string,
  maxLineBytes: number,
  marker: string,
): T | null {
  const raw = event[field];
  if (typeof raw !== 'string') return null;
  const emptyLine = JSON.stringify({ ...event, [field]: '' });
  const overhead = Buffer.byteLength(emptyLine, 'utf8');
  const budget = maxLineBytes - overhead;
  if (budget <= 0) return null;
  const markerBytes = marker ? jsonContentBytes(marker) : 0;
  const useMarker = marker.length > 0 && budget > markerBytes;
  const body = sliceToJsonBytes(raw, useMarker ? budget - markerBytes : budget);
  return { ...event, [field]: useMarker ? `${body}${marker}` : body };
}

function splitTextDelta(event: Extract<S.ChatEvent, { type: 'text_delta' }>, maxLineBytes: number): string[] | null {
  const overhead = Buffer.byteLength(JSON.stringify({ ...event, text: '' }), 'utf8');
  const budget = maxLineBytes - overhead;
  if (budget <= 0) return null;
  const lines: string[] = [];
  let offset = 0;
  while (offset < event.text.length) {
    const rest = event.text.slice(offset);
    let chunk = sliceToJsonBytes(rest, budget);
    if (chunk.length === 0) {
      // Single code point or surrogate pair exceeded budget: cannot emit within maxLineBytes.
      return null;
    }
    lines.push(JSON.stringify({ ...event, text: chunk }));
    offset += chunk.length;
  }
  return lines.length > 0 ? lines : [JSON.stringify(event)];
}

/** Serialize a runner ChatEvent into one or more NDJSON lines guaranteed to fit inside `maxLineBytes`. */
export function serializeChatEventLines(
  event: S.ChatEvent,
  maxLineBytes = RUNNER_OUTPUT_MAX_BYTES,
  log?: (msg: string) => void,
): string[] {
  const initial = JSON.stringify(event);
  const initialBytes = Buffer.byteLength(initial, 'utf8');
  if (initialBytes <= maxLineBytes) return [initial];

  log?.(`serialized ${event.type} (${initialBytes} bytes) exceeds ${maxLineBytes} byte line cap; fitting`);

  if (event.type === 'text_delta') {
    const chunks = splitTextDelta(event, maxLineBytes);
    if (chunks) return chunks;
  } else if (event.type === 'assistant_text') {
    const fitted = fitTextField({ ...event, truncated: true }, 'text', maxLineBytes, '');
    if (fitted) return [JSON.stringify(fitted)];
  } else if (event.type === 'tool_input') {
    const fitted = fitTextField(event, 'json', maxLineBytes, TRUNCATED_MARKER);
    if (fitted) return [JSON.stringify(fitted)];
  } else if (event.type === 'tool_result') {
    if (event.todos !== undefined) {
      const { todos: _dropped, ...withoutTodos } = event;
      const withoutTodosJson = JSON.stringify(withoutTodos);
      if (Buffer.byteLength(withoutTodosJson, 'utf8') <= maxLineBytes) {
        log?.(`dropped todos snapshot from oversized tool_result to fit ${maxLineBytes} byte line cap`);
        return [withoutTodosJson];
      }
      const fitted = fitTextField(withoutTodos, 'content', maxLineBytes, TRUNCATED_MARKER);
      if (fitted) return [JSON.stringify(fitted)];
    } else {
      const fitted = fitTextField(event, 'content', maxLineBytes, TRUNCATED_MARKER);
      if (fitted) return [JSON.stringify(fitted)];
    }
  } else if (event.type === 'run_warning' || event.type === 'error' || event.type === 'run_unavailable') {
    const fitted = fitTextField(event, 'message', maxLineBytes, TRUNCATED_MARKER);
    if (fitted) return [JSON.stringify(fitted)];
  } else if (event.type === 'run_finished') {
    if (event.error !== undefined) {
      const fitted = fitTextField(event, 'error', maxLineBytes, TRUNCATED_MARKER);
      if (fitted) return [JSON.stringify(fitted)];
    }
    const minimal: S.ChatEvent = {
      type: 'run_finished',
      status: event.status === 'cancelled' ? 'cancelled' : 'failed',
      failureKind: event.failureKind ?? 'infra',
      error: capMarked(`run_finished payload exceeded ${maxLineBytes} bytes`, Math.max(32, maxLineBytes - 160)),
    };
    const minimalJson = JSON.stringify(minimal);
    if (Buffer.byteLength(minimalJson, 'utf8') <= maxLineBytes) return [minimalJson];
  }

  const fallback: S.ChatEvent = {
    type: 'run_warning',
    message: capMarked(
      `sandbox event ${event.type} exceeded ${maxLineBytes} byte line cap`,
      Math.max(32, maxLineBytes - 80),
    ),
  };
  return [JSON.stringify(fallback)];
}

/** Wrap a single runner stdout line into a supervisor `event` frame, validating both inner and wrapped byte limits. */
export function wrapRunnerEventLine(
  runId: string,
  runnerLine: string,
  maxRunnerBytes = RUNNER_OUTPUT_MAX_BYTES,
  maxSupervisorBytes = S.SUPERVISOR_INPUT_MAX_BYTES,
): { ok: true; line: string } | { ok: false; reason: string } {
  const innerBytes = Buffer.byteLength(runnerLine, 'utf8');
  if (innerBytes > maxRunnerBytes) {
    return { ok: false, reason: `runner output line (${innerBytes} bytes) exceeds ${maxRunnerBytes} byte limit` };
  }
  const wrapped = `{"type":"event","runId":${JSON.stringify(runId)},"event":${runnerLine}}`;
  const wrappedBytes = Buffer.byteLength(wrapped, 'utf8');
  if (wrappedBytes > maxSupervisorBytes) {
    return {
      ok: false,
      reason: `supervisor wrapped event (${wrappedBytes} bytes) exceeds ${maxSupervisorBytes} byte limit`,
    };
  }
  return { ok: true, line: wrapped };
}

/** Serialize a supervisor output frame, chunking `stderr`, capping `rejected`/`settled`, and rejecting oversized `event` frames. */
export function serializeSupervisorOutputLines(
  frame: S.SupervisorOutput,
  maxLineBytes = S.SUPERVISOR_INPUT_MAX_BYTES,
): { ok: true; lines: string[] } | { ok: false; reason: string } {
  const json = JSON.stringify(frame);
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes <= maxLineBytes) return { ok: true, lines: [json] };

  if (frame.type === 'stderr') {
    const overhead = Buffer.byteLength(JSON.stringify({ ...frame, text: '' }), 'utf8');
    const budget = maxLineBytes - overhead;
    if (budget <= 0) return { ok: false, reason: `supervisor stderr envelope exceeds ${maxLineBytes} byte limit` };
    const lines: string[] = [];
    for (let offset = 0; offset < frame.text.length;) {
      const chunk = sliceToJsonBytes(frame.text.slice(offset), budget);
      if (chunk.length === 0) break;
      lines.push(JSON.stringify({ ...frame, text: chunk }));
      offset += chunk.length;
    }
    return lines.length > 0
      ? { ok: true, lines }
      : { ok: false, reason: `supervisor stderr chunk exceeds ${maxLineBytes} byte limit` };
  }

  if (frame.type === 'rejected') {
    const fitted = fitTextField(frame, 'message', maxLineBytes, TRUNCATED_MARKER);
    if (fitted) return { ok: true, lines: [JSON.stringify(fitted)] };
  }

  if (frame.type === 'settled' && frame.error !== undefined) {
    const fitted = fitTextField(frame, 'error', maxLineBytes, TRUNCATED_MARKER);
    if (fitted) return { ok: true, lines: [JSON.stringify(fitted)] };
  }

  return {
    ok: false,
    reason: `supervisor ${frame.type} frame (${bytes} bytes) exceeds ${maxLineBytes} byte limit`,
  };
}

const SUPERVISOR_FALLBACK_RUN_ID_BYTES = 256;
const SUPERVISOR_FALLBACK_TEXT_BYTES = 4_096;

/** Build a schema-valid bounded fallback frame when an oversize `stderr` or `settled` frame cannot be serialized. */
export function buildSupervisorFallbackFrame(
  frame: Extract<S.SupervisorOutput, { type: 'stderr' }>,
): Extract<S.SupervisorOutput, { type: 'stderr' }>;
export function buildSupervisorFallbackFrame(
  frame: Extract<S.SupervisorOutput, { type: 'settled' }>,
): Extract<S.SupervisorOutput, { type: 'settled' }>;
export function buildSupervisorFallbackFrame(
  frame: Extract<S.SupervisorOutput, { type: 'stderr' | 'settled' }>,
): Extract<S.SupervisorOutput, { type: 'stderr' | 'settled' }>;
export function buildSupervisorFallbackFrame(
  frame: Extract<S.SupervisorOutput, { type: 'stderr' | 'settled' }>,
): Extract<S.SupervisorOutput, { type: 'stderr' | 'settled' }> {
  const runId = (frame.runId ? capUtf8(frame.runId, SUPERVISOR_FALLBACK_RUN_ID_BYTES).text : '') || 'unknown';
  if (frame.type === 'stderr') {
    return { type: 'stderr', runId, text: capMarked(frame.text, SUPERVISOR_FALLBACK_TEXT_BYTES) };
  }
  return {
    type: 'settled',
    runId,
    code: frame.code,
    signal: frame.signal,
    stopped: false,
    error: capMarked(frame.error ?? 'settled frame exceeded byte limit', SUPERVISOR_FALLBACK_TEXT_BYTES),
  };
}
