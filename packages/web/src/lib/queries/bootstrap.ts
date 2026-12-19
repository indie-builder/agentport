import type { AuthMe } from '@agentport/shared';

export type BootstrapResult = { me: AuthMe; unreadCount?: number };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function parseBootstrapPayload(raw: unknown): BootstrapResult | null {
  if (!isObj(raw)) return null;
  if (
    !isObj(raw.user) ||
    typeof raw.user.businessId !== 'string' ||
    typeof raw.user.username !== 'string' ||
    typeof raw.user.name !== 'string' ||
    !Array.isArray(raw.roles) ||
    !Array.isArray(raw.grants)
  ) {
    return null;
  }
  const n = raw.unreadNotificationCount;
  const unreadCount = typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined;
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

export async function fetchAuthBootstrap(
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<BootstrapResult> {
  const res = await fetcher('/api/bootstrap', { credentials: 'include', ...(signal ? { signal } : {}) });
  if (res.status === 401) return { me: { authenticated: false } };
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const parsed = parseBootstrapPayload(await res.json().catch(() => null));
  if (!parsed) throw new Error('Invalid /api/bootstrap response');
  return parsed;
}
