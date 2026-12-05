const ORIGIN = 'http://app.invalid';

export function safeInternalPath(v: unknown): string | undefined {
  if (
    typeof v !== 'string' ||
    v.length > 2048 ||
    !v.startsWith('/') ||
    v.startsWith('//') ||
    /[\\\s]/.test(v)
  )
    return undefined;
  let u: URL;
  try {
    u = new URL(v, ORIGIN);
  } catch {
    return undefined;
  }
  if (
    u.origin !== ORIGIN ||
    /^\/login\/?$/.test(u.pathname) ||
    !u.pathname.startsWith('/') ||
    u.pathname.startsWith('//')
  )
    return undefined;
  return `${u.pathname}${u.search}${u.hash}`;
}

export const resolveReturnTo = (v: unknown): string => safeInternalPath(v) ?? '/';

export function loginPath(returnTo: unknown, reason?: 'expired'): string {
  const p = new URLSearchParams({ returnTo: resolveReturnTo(returnTo) });
  if (reason) p.set('reason', reason);
  return `/login?${p.toString()}`;
}
