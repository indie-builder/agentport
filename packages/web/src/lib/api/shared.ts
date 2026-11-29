import { authenticatedFetch, responseApiError } from '../orpc.js';

export type ApiOutput<T extends (...args: never[]) => unknown> = Awaited<ReturnType<T>>;

type Opts = { signal?: AbortSignal };
type Proc<I, O> = (input: I, opts?: Opts) => Promise<O>;

export const clientOptions = (signal?: AbortSignal): { signal?: AbortSignal } =>
  signal === undefined ? {} : { signal };

export const byId =
  <O>(fn: Proc<{ params: { id: string } }, O>) =>
  (id: string) =>
    fn({ params: { id } });

export const byIdSig =
  <O>(fn: Proc<{ params: { id: string } }, O>) =>
  (id: string, signal?: AbortSignal) =>
    fn({ params: { id } }, clientOptions(signal));

export const byBody =
  <B, O>(fn: Proc<{ body: B }, O>) =>
  (body: B) =>
    fn({ body });

export const byIdBody =
  <B, O>(fn: Proc<{ params: { id: string }; body: B }, O>) =>
  (id: string, body: B) =>
    fn({ params: { id }, body });

export const byKey =
  <K extends string, O>(key: K, fn: Proc<{ params: Record<K, string> }, O>) =>
  (val: string) =>
    fn({ params: { [key]: val } as Record<K, string> });

export const byKeySig =
  <K extends string, O>(key: K, fn: Proc<{ params: Record<K, string> }, O>) =>
  (val: string, signal?: AbortSignal) =>
    fn({ params: { [key]: val } as Record<K, string> }, clientOptions(signal));

export const byKeyBody =
  <K extends string, B, O>(key: K, fn: Proc<{ params: Record<K, string>; body: B }, O>) =>
  (val: string, body: B) =>
    fn({ params: { [key]: val } as Record<K, string>, body });

export const voidKey =
  <K extends string>(key: K, fn: Proc<{ params: Record<K, string> }, unknown>) =>
  async (val: string): Promise<void> => {
    await fn({ params: { [key]: val } as Record<K, string> });
  };

export const byQuery =
  <Q, O>(fn: Proc<{ query: Q }, O>) =>
  (query: Q, signal?: AbortSignal) =>
    fn({ query }, clientOptions(signal));

export const byOptQuery =
  <Q extends object, O>(fn: Proc<{ query: Q }, O>) =>
  (query = {} as Q, signal?: AbortSignal) =>
    fn({ query }, clientOptions(signal));

export const byCursor =
  <O>(fn: Proc<{ query: { cursor?: string } }, O>) =>
  (cursor?: string, signal?: AbortSignal) =>
    fn({ query: cursor === undefined ? {} : { cursor } }, clientOptions(signal));

export const withUpdatedAt = <T extends object>(input: T, expectedUpdatedAt?: string) => ({
  ...input,
  ...(expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt }),
});

export function querySearch(query: Record<string, string | undefined>): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v) params.set(k, v);
  return params.size > 0 ? `?${params.toString()}` : '';
}

export async function nativeRequest<T>(
  path: string,
  {
    method = 'GET',
    body,
    signal,
    responseType = 'json',
    onResponse,
  }: {
    method?: string;
    body?: unknown;
    signal?: AbortSignal | undefined;
    responseType?: 'json' | 'blob' | 'text';
    onResponse?: (response: Response) => void;
  } = {},
): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) {
    headers['content-type'] =
      body instanceof Blob ? body.type || 'application/zip' : 'application/json';
  }
  const res = await authenticatedFetch(`/api${path}`, {
    method,
    ...(signal === undefined ? {} : { signal }),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(body === undefined ? {} : { body: body instanceof Blob ? body : JSON.stringify(body) }),
  });
  if (!res.ok) throw await responseApiError(res);

  if (res.status === 204) return undefined as T;
  onResponse?.(res);
  if (responseType === 'text') return (await res.text()) as T;
  return (responseType === 'blob' ? await res.blob() : await res.json()) as T;
}
