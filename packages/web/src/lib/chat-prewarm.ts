export const PREWARM_MIN_CHARS = 3;
export const PREWARM_DEBOUNCE_MS = 400;
export const PREWARM_COOLDOWN_MS = 10_000;
const MAX_COOLDOWN_ENTRIES = 64;

export interface PrewarmRequest {
  agentId: string;
  conversationId?: string;
}

interface PrewarmScheduleInput {
  text: string;
  agentId: string | null | undefined;
  conversationId?: string | null | undefined;
  running?: boolean | undefined;
  enabled?: boolean | undefined;
}

export function prewarmKey(agentId: string, conversationId?: string | null): string {
  return `${agentId}:${conversationId ?? ''}`;
}

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export async function postChatPrewarm(req: PrewarmRequest, fetchImpl: FetchLike = globalThis.fetch): Promise<boolean> {
  if (typeof fetchImpl !== 'function') return false;
  try {
    const res = await fetchImpl('/api/chat/prewarm', {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(req),
    });
    if (!res.ok) return false;
    const data: unknown = await res.json().catch(() => null);
    return typeof data === 'object' && data !== null && (data as { accepted?: unknown }).accepted === true;
  } catch {
    return false;
  }
}

interface ChatPrewarmerOptions {
  debounceMs?: number;
  cooldownMs?: number;
  minChars?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
  send?: (req: PrewarmRequest) => Promise<unknown> | void;
}

interface ChatPrewarmer {
  schedule: (input: PrewarmScheduleInput) => void;
  cancel: () => void;
  reset: () => void;
}

export function createChatPrewarmer(opts: ChatPrewarmerOptions = {}): ChatPrewarmer {
  const debounceMs = opts.debounceMs ?? PREWARM_DEBOUNCE_MS;
  const cooldownMs = opts.cooldownMs ?? PREWARM_COOLDOWN_MS;
  const minChars = opts.minChars ?? PREWARM_MIN_CHARS;
  const now = opts.now ?? (() => Date.now());
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((id) => clearTimeout(id));
  const send = opts.send ?? ((req) => postChatPrewarm(req));

  let timer: ReturnType<typeof setTimeout> | null = null;
  const lastSentAt = new Map<string, number>();

  const cancel = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  };

  const isCoolingDown = (key: string): boolean => {
    const prev = lastSentAt.get(key);
    return prev !== undefined && now() - prev < cooldownMs;
  };

  const recordSent = (key: string) => {
    if (lastSentAt.has(key)) lastSentAt.delete(key);
    lastSentAt.set(key, now());
    if (lastSentAt.size > MAX_COOLDOWN_ENTRIES) {
      const oldest = lastSentAt.keys().next().value;
      if (oldest !== undefined) lastSentAt.delete(oldest);
    }
  };

  const schedule = (input: PrewarmScheduleInput) => {
    cancel();
    if (input.enabled === false || input.running) return;
    const agentId = input.agentId?.trim();
    if (!agentId) return;
    if (input.text.trim().length < minChars) return;

    const conversationId = input.conversationId ?? undefined;
    const key = prewarmKey(agentId, conversationId);
    if (isCoolingDown(key)) return;

    timer = setTimer(() => {
      timer = null;
      if (isCoolingDown(key)) return;
      recordSent(key);
      const req: PrewarmRequest = conversationId ? { agentId, conversationId } : { agentId };
      void Promise.resolve(send(req)).catch(() => undefined);
    }, debounceMs);
  };

  const reset = () => {
    cancel();
    lastSentAt.clear();
  };

  return { schedule, cancel, reset };
}
