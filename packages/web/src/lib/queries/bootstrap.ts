import type { AuthMe } from '@agentport/shared';

export type BootstrapResult = { me: AuthMe; unreadCount?: number };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const readUnread = (raw: Record<string, unknown>): number | undefined => {
  const n = raw.unreadNotificationCount ?? raw.unreadCount;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined;
};

export function parseBootstrapPayload(raw: unknown): { me?: AuthMe; unreadCount?: number } | null {
  if (!isObj(raw)) return null;
  const unreadCount = readUnread(raw);
  if (raw.authenticated === false) return { me: { authenticated: false } };
  if (
    isObj(raw.user) &&
    typeof raw.user.businessId === 'string' &&
    typeof raw.user.username === 'string' &&
    typeof raw.user.name === 'string' &&
    Array.isArray(raw.roles) &&
    Array.isArray(raw.grants)
  ) {
    return {
      me: {
        authenticated: true,
        user: { businessId: raw.user.businessId, username: raw.user.username, name: raw.user.name },
        roles: raw.roles as Extract<AuthMe, { authenticated: true }>['roles'],
        grants: raw.grants as Extract<AuthMe, { authenticated: true }>['grants'],
      },
      ...(unreadCount !== undefined ? { unreadCount } : {}),
    };
  }
  return unreadCount !== undefined ? { unreadCount } : null;
}

export async function fetchAuthBootstrap(
  fallback: (sig?: AbortSignal) => Promise<AuthMe>,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<BootstrapResult> {
  let unreadCount: number | undefined;
  try {
    const res = await fetcher('/api/bootstrap', { credentials: 'include', ...(signal ? { signal } : {}) });
    if (res.status === 401) return { me: { authenticated: false } };
    if (res.ok) {
      const parsed = parseBootstrapPayload(await res.json().catch(() => null));
      if (parsed?.unreadCount !== undefined) unreadCount = parsed.unreadCount;
      if (parsed?.me) return { me: parsed.me, ...(unreadCount !== undefined ? { unreadCount } : {}) };
    }
  } catch (err) {
    if ((err as { name?: string } | null)?.name === 'AbortError') throw err;
  }
  const me = await fallback(signal);
  return { me, ...(unreadCount !== undefined ? { unreadCount } : {}) };
}
