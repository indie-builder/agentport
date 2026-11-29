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

export const byBodyField =
  <K extends string, V, O>(key: K, fn: Proc<{ body: Record<K, V> }, O>) =>
  (val: V) =>
    fn({ body: { [key]: val } as Record<K, V> });

export const byIdBody =
  <B, O>(fn: Proc<{ params: { id: string }; body: B }, O>) =>
  (id: string, body: B, signal?: AbortSignal) =>
    fn({ params: { id }, body }, clientOptions(signal));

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

export const byKeyField =
  <PK extends string, BK extends string, V, O>(
    pk: PK,
    bk: BK,
    fn: Proc<{ params: Record<PK, string>; body: Record<BK, V> }, O>,
  ) =>
  (p: string, v: V) =>
    fn({ params: { [pk]: p } as Record<PK, string>, body: { [bk]: v } as Record<BK, V> });

export const byIdField = <K extends string, V, O>(
  key: K,
  fn: Proc<{ params: { id: string }; body: Record<K, V> }, O>,
) => byKeyField('id', key, fn);

export const byPair =
  <P1 extends string, P2 extends string, O, V2 = string>(
    p1: P1,
    p2: P2,
    fn: Proc<{ params: Record<P1, string> & Record<P2, V2> }, O>,
  ) =>
  (a: string, b: V2, signal?: AbortSignal) =>
    fn(
      { params: { [p1]: a, [p2]: b } as Record<P1, string> & Record<P2, V2> },
      clientOptions(signal),
    );

export const byPairBody =
  <P1 extends string, P2 extends string, B, O>(
    p1: P1,
    p2: P2,
    fn: Proc<{ params: Record<P1, string> & Record<P2, string>; body: B }, O>,
  ) =>
  (a: string, b: string, body: B) =>
    fn({ params: { [p1]: a, [p2]: b } as Record<P1, string> & Record<P2, string>, body });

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

export const byKeyQuery =
  <PK extends string, Q extends object, O>(
    pk: PK,
    fn: Proc<{ params: Record<PK, string>; query: Q }, O>,
  ) =>
  (val: string, query = {} as Q, signal?: AbortSignal) =>
    fn({ params: { [pk]: val } as Record<PK, string>, query }, clientOptions(signal));

export const byCursor =
  <O>(fn: Proc<{ query: { cursor?: string } }, O>) =>
  (cursor?: string, signal?: AbortSignal) =>
    fn({ query: cursor === undefined ? {} : { cursor } }, clientOptions(signal));

export const byKeyCursor =
  <PK extends string, O>(
    pk: PK,
    fn: Proc<{ params: Record<PK, string>; query: { cursor?: string } }, O>,
  ) =>
  (val: string, cursor?: string, signal?: AbortSignal) =>
    fn(
      {
        params: { [pk]: val } as Record<PK, string>,
        query: cursor === undefined ? {} : { cursor },
      },
      clientOptions(signal),
    );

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
