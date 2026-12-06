import * as S from '@agentport/shared';
import {
  type ContractProcedure,
  type ErrorMap,
  type HTTPMethod,
  type HTTPPath,
  type MergedErrorMap,
  oc,
  type Schema,
} from '@orpc/contract';
import { z } from 'zod';

type ErrorCode = S.ErrorCode;
type PermissionId = S.PermissionId;
export type RouteAccess =
  | { kind: 'public'; reason: string }
  | { kind: 'authenticated' }
  | { kind: 'permission'; permissionId: PermissionId }
  | { kind: 'service'; boundary: 'mcp' | 'share-token' | 'api-token' | 'webhook'; reason: string };
export type RouteMeta = { access: RouteAccess; rateLimit?: number };

const errorFor = <const T extends ErrorCode>(code: T) => ({
  status: S.ERROR_META[code].status,
  data: S.problemSchema.extend({ code: z.literal(code) }),
});
type ErrRec<T extends readonly ErrorCode[]> = { [K in T[number]]: ReturnType<typeof errorFor> };
export const domainErrors = <const T extends readonly ErrorCode[]>(...codes: T) =>
  Object.fromEntries(codes.map((c) => [c, errorFor(c)])) as ErrRec<T>;

const BASE_CODES = [
  'INVALID_INPUT',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'PAYLOAD_TOO_LARGE',
  'UNSUPPORTED_MEDIA_TYPE',
  'RATE_LIMITED',
  'INTERNAL_ERROR',
  'RESPONSE_INVALID',
  'SERVICE_UNAVAILABLE',
  'UPSTREAM_FAILED',
] as const satisfies readonly ErrorCode[];
export const contractErrors = domainErrors(...BASE_CODES);
export type DomainErrorCode = Exclude<ErrorCode, keyof typeof contractErrors>;

const statusCodes = new Map<number, ErrorCode>(
  ([...BASE_CODES, 'CONFLICT'] as const)
    .filter((c) => c !== 'RESPONSE_INVALID')
    .map((c) => [S.ERROR_META[c].status, c]),
);
export const errorCodeForStatus = (status: number): ErrorCode => statusCodes.get(status) ?? 'INTERNAL_ERROR';
export const contractProcedure = oc
  .$meta<Partial<RouteMeta>>({})
  .$route({ inputStructure: 'detailed' })
  .errors(contractErrors);

export const obj = z.object;
export const arr = z.array;
export const str = z.string();
export const nStr = str.nullable();
export const oStr = str.optional();
export const strArr = arr(str);
export const ne = str.min(1);
export const nId = ne.nullable();
export const oId = ne.optional();
export const int = z.number().int();
export const nInt = int.nullable();
export const bool = z.boolean();
export const rec = z.record(str, z.unknown());
export const voidOut = z.void();
export const undefOut = z.undefined();
export const ok = obj({ ok: z.literal(true) });
export const id = S.idParams;
export const pq = S.pageQuerySchema;
export const pageOf = S.cursorPageSchema;
export const C = ['CONFLICT'] as const;
export const CS = ['CONFLICT', 'CONFLICT_STALE'] as const;
export const trim = (max: number) => str.trim().min(1).max(max);
export const cInt = (min: number, max: number, def: number) => z.coerce.number().int().min(min).max(max).default(def);

type Split<T extends string> = T extends `${infer H} ${infer R}` ? H | Split<R> : T;
const mapKeys =
  <T extends z.ZodType>(t: T) =>
  <const K extends string>(keys: K) =>
    Object.fromEntries(keys.split(' ').map((k) => [k, t])) as Record<Split<K>, T>;
export const strs = mapKeys(str);
export const nStrs = mapKeys(nStr);
export const oStrs = mapKeys(oStr);
export const ints = mapKeys(int);
export const nums = mapKeys(z.number());
export const bools = mapKeys(bool);
export const enm = <const K extends string>(s: K) => z.enum(s.split(' ') as [Split<K>, ...Split<K>[]]);

const keyMask = <const K extends string>(keys: K) => Object.fromEntries(keys.split(' ').map((k) => [k, true])) as never;
export function pick<T extends z.ZodRawShape, const K extends string>(
  s: z.ZodObject<T>,
  keys: K & (Exclude<Split<K>, keyof T & string> extends never ? K : never),
): z.ZodObject<Pick<T, Split<K> & keyof T>> {
  return s.pick(keyMask(keys)) as z.ZodObject<Pick<T, Split<K> & keyof T>>;
}
export function omit<T extends z.ZodRawShape, const K extends string>(
  s: z.ZodObject<T>,
  keys: K & (Exclude<Split<K>, keyof T & string> extends never ? K : never),
): z.ZodObject<Omit<T, Split<K> & keyof T>> {
  return s.omit(keyMask(keys)) as z.ZodObject<Omit<T, Split<K> & keyof T>>;
}

export const idParam = <const K extends string>(k: K) => obj({ [k]: ne } as Record<K, typeof ne>);
export const typeIdParam = (entity: S.EntityIdKind) => obj({ id: S.typeIdSchema(entity) });
export const idPair = <const K extends string>(k: K) =>
  obj({ id: ne, [k]: ne } as { id: typeof ne } & Record<K, typeof ne>);
export const itemsOf = <T extends z.ZodType>(s: T) => obj({ items: arr(s) });
export const statusBody = <const Code extends number, B extends z.ZodType>(status: Code, body: B) =>
  obj({ status: z.literal(status), body });

type StripDefault<T> = T extends z.ZodDefault<infer Inner> ? Inner : T;
export const stripDefaults = <T extends z.ZodRawShape>(schema: z.ZodObject<T>) =>
  obj(
    Object.fromEntries(
      Object.entries(schema.shape).map(([k, v]) => [k, v instanceof z.ZodDefault ? v.removeDefault() : v]),
    ) as { [K in keyof T]: StripDefault<T[K]> },
  );

export type AccessArg = PermissionId | 'auth' | RouteAccess;
type PermArg<Perm extends string> = Perm extends ''
  ? AccessArg
  : (Extract<PermissionId, `${Perm}.${string}`> extends `${Perm}.${infer Rest}` ? Rest : never) | 'auth' | RouteAccess;
type MethodSpec = HTTPMethod | `${HTTPMethod}:${201 | 202 | 204}`;
export type RouteSpec = MethodSpec | `${MethodSpec} ${HTTPPath}`;
const toAccess = (a: string | RouteAccess, perm?: string): RouteAccess =>
  typeof a === 'string'
    ? a === 'auth'
      ? { kind: 'authenticated' }
      : { kind: 'permission', permissionId: (perm ? `${perm}.${a}` : a) as PermissionId }
    : a;

type ZOpt = z.ZodType | undefined;
type Opts<
  P = ZOpt,
  Q = ZOpt,
  B = ZOpt,
  H = ZOpt,
  Empty = true | undefined,
  E = readonly ErrorCode[] | undefined,
  EM = ErrorMap | undefined,
> = {
  p?: P;
  q?: Q;
  b?: B;
  h?: H;
  empty?: Empty;
  e?: E;
  em?: EM;
  rl?: number;
  detailed?: true;
};
type InShape<P, Q, B, H> = ([P] extends [z.ZodType] ? { params: P } : Record<never, never>) &
  ([Q] extends [z.ZodType] ? { query: Q } : Record<never, never>) &
  ([B] extends [z.ZodType] ? { body: B } : Record<never, never>) &
  ([H] extends [z.ZodType] ? { headers: H } : Record<never, never>);
type InOf<P, Q, B, H, Empty> = [Exclude<P | Q | B | H, undefined>] extends [never]
  ? Empty extends true
    ? z.ZodObject<Record<never, never>>
    : Schema<unknown, unknown>
  : z.ZodObject<InShape<P, Q, B, H>>;
type BaseErrs = typeof contractErrors;
type ErrsOf<E, EM> = EM extends ErrorMap
  ? MergedErrorMap<BaseErrs, EM>
  : E extends readonly ErrorCode[]
    ? MergedErrorMap<BaseErrs, ErrRec<E>>
    : BaseErrs;
type MergeE<A extends readonly ErrorCode[], B> = B extends readonly ErrorCode[]
  ? readonly [...A, ...B]
  : A extends readonly []
    ? undefined
    : A;

function buildEp(
  prefix: '' | HTTPPath,
  spec: RouteSpec,
  access: string | RouteAccess,
  out: z.ZodType,
  opts?: Opts,
  def?: { p?: ZOpt; e?: readonly ErrorCode[] | undefined; perm?: string | undefined },
): unknown {
  const sp = spec.indexOf(' ');
  const head = sp === -1 ? spec : spec.slice(0, sp);
  const colon = head.indexOf(':');
  const method = (colon === -1 ? head : head.slice(0, colon)) as HTTPMethod;
  const specStatus = colon === -1 ? undefined : Number(head.slice(colon + 1));
  const path = `${prefix}${sp === -1 ? '' : spec.slice(sp + 1)}` as HTTPPath;
  const codes = def?.e?.length ? [...def.e, ...(opts?.e ?? [])] : opts?.e;
  const withErrs = opts?.em
    ? contractProcedure.errors(opts.em)
    : codes?.length
      ? contractProcedure.errors(domainErrors(...codes))
      : contractProcedure;
  const status = specStatus ?? (out === voidOut || out === undefOut ? 204 : undefined);
  const routed = withErrs
    .meta({
      access: toAccess(access, def?.perm),
      ...(opts?.rl === undefined ? {} : { rateLimit: opts.rl }),
    })
    .route({
      method,
      path,
      ...(status === undefined ? {} : { successStatus: status }),
      ...(opts?.detailed ? { outputStructure: 'detailed' } : {}),
    });
  const shape: Record<string, z.ZodType> = {};
  const p = opts?.p ?? def?.p;
  if (p) shape.params = p;
  if (opts?.q) shape.query = opts.q;
  if (opts?.b) shape.body = opts.b;
  if (opts?.h) shape.headers = opts.h;
  return (Object.keys(shape).length > 0 || opts?.empty ? routed.input(obj(shape)) : routed).output(out);
}

type EpFn<DP extends ZOpt, DE extends readonly ErrorCode[], FixedA extends boolean, Perm extends string = ''> = <
  Out extends z.ZodType,
  P extends ZOpt = DP,
  Q extends ZOpt = undefined,
  B extends ZOpt = undefined,
  H extends ZOpt = undefined,
  Empty extends true | undefined = undefined,
  const E extends readonly ErrorCode[] | undefined = undefined,
  EM extends ErrorMap | undefined = undefined,
>(
  ...args: FixedA extends true
    ? [spec: RouteSpec, out: Out, opts?: Opts<P, Q, B, H, Empty, E, EM>]
    : [spec: RouteSpec, access: PermArg<Perm>, out: Out, opts?: Opts<P, Q, B, H, Empty, E, EM>]
) => ContractProcedure<InOf<P, Q, B, H, Empty>, Out, ErrsOf<MergeE<DE, E>, EM>, Partial<RouteMeta>>;

const wrap = <Fn>(fn: unknown): Fn => fn as Fn;
export const ep = wrap<EpFn<undefined, readonly [], false>>((s: RouteSpec, a: AccessArg, o: z.ZodType, x?: Opts) =>
  buildEp('', s, a, o, x),
);
export const scope = <
  DP extends ZOpt = undefined,
  const DE extends readonly ErrorCode[] = readonly [],
  const Perm extends string = '',
>(
  prefix: '' | HTTPPath,
  def?: { p?: DP; e?: DE; perm?: Perm },
): EpFn<DP, DE, false, Perm> =>
  wrap((s: RouteSpec, a: string | RouteAccess, o: z.ZodType, x?: Opts) => buildEp(prefix, s, a, o, x, def));
export const scopeA = <DP extends ZOpt = undefined, const DE extends readonly ErrorCode[] = readonly []>(
  prefix: '' | HTTPPath,
  access: AccessArg,
  def?: { p?: DP; e?: DE },
): EpFn<DP, DE, true> => wrap((s: RouteSpec, o: z.ZodType, x?: Opts) => buildEp(prefix, s, access, o, x, def));
