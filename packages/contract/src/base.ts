import * as S from '@agentport/shared';
import {
  defineMeta,
  type ErrorMap,
  type InitialInputSchema,
  type MergedErrorMap,
  oc,
  type ProcedureContract,
} from '@orpc/contract';
import { getOpenAPIMeta, openapi, type OpenAPIMeta } from '@orpc/openapi';
import { z } from 'zod';

type HTTPMethod = NonNullable<OpenAPIMeta['method']>;
type HTTPPath = NonNullable<OpenAPIMeta['path']>;
type ErrorCode = S.ErrorCode;
type PermissionId = S.PermissionId;
export type RouteAccess =
  | { kind: 'public'; reason: string }
  | { kind: 'authenticated' }
  | { kind: 'permission'; permissionId: PermissionId }
  | { kind: 'service'; boundary: 'mcp' | 'share-token' | 'api-token' | 'webhook'; reason: string };
export type RouteMeta = { access: RouteAccess; rateLimit?: number };

const [routeMeta, getRouteMeta] = defineMeta('agentport', (incoming: Partial<RouteMeta>, current) => ({
  ...current,
  ...incoming,
}));
export { getOpenAPIMeta, getRouteMeta };

const errorFor = <const T extends ErrorCode>(code: T) => ({
  data: S.problemSchema.extend({ code: z.literal(code) }),
});
type ErrRec<T extends readonly ErrorCode[]> = { [K in T[number]]: ReturnType<typeof errorFor> };
const domainErrors = <const T extends readonly ErrorCode[]>(...codes: T) =>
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
const contractErrors = domainErrors(...BASE_CODES);

const statusCodes = new Map<number, ErrorCode>(
  ([...BASE_CODES, 'CONFLICT'] as const)
    .filter((c) => c !== 'RESPONSE_INVALID')
    .map((c) => [S.ERROR_META[c].status, c]),
);
export const errorCodeForStatus = (status: number): ErrorCode => statusCodes.get(status) ?? 'INTERNAL_ERROR';
const contractProcedure = oc.meta(openapi({ inputStructure: 'detailed' })).errors(contractErrors);

export const errorsWith = <Ext extends z.ZodRawShape, const Extra extends readonly ErrorCode[]>(
  ext: Ext,
  ...extra: Extra
) => {
  const base = S.problemSchema.extend(ext);
  type Codes = (typeof BASE_CODES)[number] | Extra[number];
  return Object.fromEntries(
    [...BASE_CODES, ...extra].map((c) => [c, { data: base.extend({ code: z.literal(c) }) }]),
  ) as {
    [K in Codes]: { data: z.ZodObject<typeof S.problemSchema.shape & Ext & { code: z.ZodLiteral<K> }> };
  };
};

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
export const nNum = z.number().nullable();
export const bool = z.boolean();
export const rec = z.record(str, z.unknown());
export const voidOut = z.void();
export const undefOut = z.undefined();
export const ok = obj({ ok: z.literal(true) });
const id = S.idParams;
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
const nes = mapKeys(ne);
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

export const idObj = <const K extends string>(k: K) => obj(nes(k));
export const typeIdParam = (entity: S.EntityIdKind) => obj({ id: S.typeIdSchema(entity) });
export const typeIdObj = <T extends Record<string, S.EntityIdKind>>(spec: T) =>
  obj(
    Object.fromEntries(Object.entries(spec).map(([k, entity]) => [k, S.typeIdSchema(entity)])) as {
      [K in keyof T]: ReturnType<typeof S.typeIdSchema>;
    },
  );
export const itemsOf = <T extends z.ZodType>(s: T) => obj({ items: arr(s) });
export const statusBody = <const Code extends number, B extends z.ZodType>(status: Code, body: B) =>
  obj({ status: z.literal(status), body });
export const statusBodies = <const A extends number, const B extends number, T extends z.ZodType>(
  a: A,
  b: B,
  body: T,
) => z.union([statusBody(a, body), statusBody(b, body)]);

type StripDefault<T> = T extends z.ZodDefault<infer Inner> ? Inner : T;
export const stripDefaults = <T extends z.ZodRawShape>(schema: z.ZodObject<T>) =>
  obj(
    Object.fromEntries(
      Object.entries(schema.shape).map(([k, v]) => [k, v instanceof z.ZodDefault ? v.unwrap() : v]),
    ) as { [K in keyof T]: StripDefault<T[K]> },
  );

type AccessArg = PermissionId | 'auth' | RouteAccess;
type PermArg<Perm extends string> = Perm extends ''
  ? AccessArg
  : (Extract<PermissionId, `${Perm}.${string}`> extends `${Perm}.${infer Rest}` ? Rest : never) | 'auth' | RouteAccess;
type RwPerm = {
  [K in PermissionId]: K extends `${infer P}.read` ? (`${P}.manage` extends PermissionId ? P : never) : never;
}[PermissionId];
type MethodSpec = HTTPMethod | `${HTTPMethod}:${201 | 202 | 204}`;
type RouteSpec = MethodSpec | `${MethodSpec} ${HTTPPath}`;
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
    : InitialInputSchema
  : z.ZodObject<InShape<P, Q, B, H>>;
type BaseErrs = typeof contractErrors;
type ErrsOf<E, EM = undefined> = EM extends ErrorMap
  ? MergedErrorMap<BaseErrs, EM>
  : E extends readonly ErrorCode[]
    ? MergedErrorMap<BaseErrs, ErrRec<E>>
    : BaseErrs;
type MergeE<A extends readonly ErrorCode[], B = undefined> = B extends readonly ErrorCode[]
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
  const routed = withErrs.meta(
    routeMeta({ access: toAccess(access, def?.perm), ...(opts?.rl === undefined ? {} : { rateLimit: opts.rl }) }),
    openapi({
      method,
      path,
      ...(status === undefined ? {} : { successStatus: status }),
      ...(opts?.detailed ? { outputStructure: 'detailed' } : {}),
    }),
  );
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
) => ProcedureContract<InOf<P, Q, B, H, Empty>, Out, ErrsOf<MergeE<DE, E>, EM>>;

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

export const res = <const Perm extends string = '', const DE extends readonly ErrorCode[] = readonly []>(
  prefix: HTTPPath,
  def?: { e?: DE; perm?: Perm; entity?: S.EntityIdKind },
) => [scope(prefix, def), scope(`${prefix}/{id}`, { ...def, p: def?.entity ? typeIdParam(def.entity) : id })] as const;

export const rwA = <const DE extends readonly ErrorCode[] = readonly []>(
  prefix: '' | HTTPPath,
  perm: RwPerm,
  def?: { e?: DE },
) =>
  [scopeA(prefix, `${perm}.read` as PermissionId, def), scopeA(prefix, `${perm}.manage` as PermissionId, def)] as const;

type CrudList<Out extends z.ZodType, Q, DE0 extends readonly ErrorCode[]> = ProcedureContract<
  InOf<undefined, Q, undefined, undefined, undefined>,
  [Q] extends [z.ZodType] ? ReturnType<typeof pageOf<Out>> : z.ZodArray<Out>,
  ErrsOf<MergeE<DE0>>
>;
export const crudA = <
  const DE0 extends readonly ErrorCode[],
  Out extends z.ZodType,
  CB extends z.ZodType,
  UB extends z.ZodType,
  Q extends ZOpt = undefined,
  const CE extends readonly ErrorCode[] | undefined = undefined,
  const UE extends readonly ErrorCode[] | undefined = undefined,
  const DE extends readonly ErrorCode[] | undefined = undefined,
>(
  [r, m]: readonly [EpFn<undefined, DE0, true>, EpFn<undefined, DE0, true>],
  path: '' | HTTPPath,
  out: Out,
  cb: CB,
  ub: UB,
  o?: { q?: Q; ce?: CE; ue?: UE; de?: DE; entity?: S.EntityIdKind },
) => {
  const p = path ? ` ${path}` : '';
  const idP = o?.entity ? typeIdParam(o.entity) : id;
  return {
    list: wrap<CrudList<Out, Q, DE0>>(
      o?.q ? r(`GET${p}` as RouteSpec, pageOf(out), { q: o.q }) : r(`GET${p}` as RouteSpec, arr(out)),
    ),
    create: m(`POST:201${p}` as RouteSpec, out, { b: cb, e: o?.ce as CE }),
    update: m(`PATCH ${path}/{id}` as RouteSpec, out, { p: idP, b: ub, e: o?.ue as UE }),
    remove: m(`DELETE ${path}/{id}` as RouteSpec, voidOut, { p: idP, e: o?.de as DE }),
  };
};
