const DEFAULT_ORIGIN = 'http://localhost:3000';
const DEFAULT_WEBHOOK_FORWARD_URL = 'http://localhost:3000/webhook';

function normalizeOrigin(origin?: string): string {
  const raw = (origin ?? (typeof window !== 'undefined' ? window.location.origin : DEFAULT_ORIGIN)).trim();
  const clean = raw.replace(/\/+$/, '');
  return clean || DEFAULT_ORIGIN;
}

export function buildCliLoginCommand(origin?: string): string {
  return `agentport login --url ${normalizeOrigin(origin)} --token <atk_...>`;
}

export function buildCliListenCommand(
  origin?: string,
  options?: { forwardTo?: string | undefined; events?: readonly string[] | undefined },
): string {
  const forwardTo = options?.forwardTo?.trim() || DEFAULT_WEBHOOK_FORWARD_URL;
  const events = (options?.events ?? []).filter(Boolean);
  const base = `agentport listen --url ${normalizeOrigin(origin)} --forward-to ${forwardTo}`;
  return events.length > 0 ? `${base} --events ${events.join(',')}` : base;
}
