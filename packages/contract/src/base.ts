import type { ErrorCode, PermissionId } from '@agentport/shared';
import * as s from '@agentport/shared';
import {
  type AnySchema,
  type ContractBuilder,
  ContractProcedure,
  type ErrorMap,
  type HTTPMethod,
  type HTTPPath,
  type MergedErrorMap,
  mergeMeta,
  mergeRoute,
  type OutputStructure,
  oc,
  type Schema,
} from '@orpc/contract';
import { z } from 'zod';
import type { RouteAccess, RouteMeta } from './access.js';
import { contractErrors, domainErrors } from './errors.js';

export const contractProcedure = oc
  .$meta<Partial<RouteMeta>>({})
  .$route({ inputStructure: 'detailed' })
  .errors(contractErrors);

export type AccessSpec = RouteAccess | PermissionId;
export const authed: RouteAccess = { kind: 'authenticated' };
export const pub = (reason: string): RouteAccess => ({ kind: 'public', reason });
export const serviceAccess = (
  boundary: Extract<RouteAccess, { kind: 'service' }>['boundary'],
  reason: string,
): RouteAccess => ({ kind: 'service', boundary, reason });

export const reqId = z.string().min(1);
export const emptyInput = z.object({});
export const okOutput = z.object({ ok: z.literal(true) });
export const trimStr = (max: number) => z.string().trim().min(1).max(max);
export const itemsOf = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item) });
export const paged = s.cursorPageSchema;
export const pageQ = s.pageQuerySchema;
export const statusBody = <const N extends number, T extends z.ZodType>(status: N, body: T) =>
  z.object({ status: z.literal(status), body });
export const boolQuery = (fallback: 'true' | 'false') =>
  z
    .enum(['true', 'false'])
    .default(fallback)
    .transform((v) => v === 'true');

type UnwrapDefault<T extends z.core.SomeType> = T extends z.ZodDefault<infer Inner> ? Inner : T;
type OptField<T extends z.core.SomeType> =
  UnwrapDefault<T> extends z.ZodOptional<infer _>
    ? UnwrapDefault<T>
    : z.ZodOptional<UnwrapDefault<T>>;

export function patchOf<Shape extends z.ZodRawShape>(schema: z.ZodObject<Shape>) {
  return z.object(
    Object.fromEntries(
      Object.entries(schema.shape).map(([k, f]) => {
        const u = f instanceof z.ZodDefault ? f.unwrap() : f;
        return [k, u instanceof z.ZodOptional ? u : z.optional(u)];
      }),
    ) as { [K in keyof Shape]: OptField<Shape[K]> },
  );
}

const resolveAccess = (a: AccessSpec): RouteAccess =>
  typeof a === 'string' ? { kind: 'permission', permissionId: a } : a;

export type DomainErrorMap<C extends readonly ErrorCode[]> = ReturnType<typeof domainErrors<C>>;
type InputKey = 'params' | 'query' | 'body' | 'headers';
type InputShape<T, D> = {
  [K in InputKey as K extends keyof T
    ? T[K] extends z.ZodType
      ? K
      : never
    : K extends 'params'
      ? D extends z.ZodType
        ? K
        : never
      : never]: K extends keyof T ? Extract<T[K], z.ZodType> : Extract<D, z.ZodType>;
};
type InputOf<T, D> = T extends { input: infer I extends AnySchema }
  ? I
  : keyof InputShape<T, D> extends never
    ? Schema<unknown, unknown>
    : z.ZodObject<InputShape<T, D>>;
type ErrorsOf<E extends ErrorMap, T> = MergedErrorMap<
  E,
  (T extends { errors: infer C extends readonly ErrorCode[] } ? DomainErrorMap<C> : Empty) &
    (T extends { errorMap: infer Em extends ErrorMap } ? Em : Empty)
>;

export type OpOpts = {
  readonly params?: z.ZodType;
  readonly query?: z.ZodType;
  readonly body?: z.ZodType;
  readonly headers?: z.ZodType;
  readonly input?: AnySchema;
  readonly status?: number;
  readonly outputStructure?: OutputStructure;
  readonly rateLimit?: number;
  readonly errors?: readonly ErrorCode[];
  readonly errorMap?: ErrorMap;
};

type SubPath<P extends string> = P extends '' ? HTTPPath : '' | HTTPPath;
type Empty = Record<never, never>;
type Proc<E extends ErrorMap, D, O extends AnySchema, T> = ContractProcedure<
  InputOf<T, D>,
  O,
  ErrorsOf<E, T>,
  Partial<RouteMeta>
>;
type MethodKey = 'get' | 'post' | 'created' | 'accepted' | 'put' | 'patch' | 'del';

export type MethodOp<E extends ErrorMap, P extends string, D> = <
  O extends AnySchema,
  const T extends OpOpts = Empty,
>(
  path: SubPath<P>,
  access: AccessSpec,
  output: O,
  opts?: T,
) => Proc<E, D, O, T>;
export type VoidOp<E extends ErrorMap, P extends string, D> = <const T extends OpOpts = Empty>(
  path: SubPath<P>,
  access: AccessSpec,
  opts?: T,
) => Proc<E, D, z.ZodVoid, T>;
export type ScopedOp<E extends ErrorMap, P extends string, D> = <
  O extends AnySchema,
  const T extends OpOpts = Empty,
>(
  path: SubPath<P>,
  output: O,
  opts?: T,
) => Proc<E, D, O, T>;
export type ScopedVoidOp<E extends ErrorMap, P extends string, D> = <
  const T extends OpOpts = Empty,
>(
  path: SubPath<P>,
  opts?: T,
) => Proc<E, D, z.ZodVoid, T>;

export type AccessOps<E extends ErrorMap, P extends string, D> = Record<
  MethodKey,
  ScopedOp<E, P, D>
> & { delVoid: ScopedVoidOp<E, P, D> };
export type ScopeOps<
  E extends ErrorMap,
  P extends string,
  D extends z.ZodType | undefined,
> = Record<MethodKey, MethodOp<E, P, D>> & {
  delVoid: VoidOp<E, P, D>;
  access: (fixed: AccessSpec) => AccessOps<E, P, D>;
  with: <
    NP extends string = '',
    ND extends z.ZodType | undefined = D,
    const NC extends readonly ErrorCode[] = readonly [],
  >(next: {
    prefix?: NP;
    params?: ND;
    errors?: NC;
  }) => ScopeOps<
    ([NC] extends [readonly []] ? E : MergedErrorMap<E, DomainErrorMap<NC>>) & ErrorMap,
    `${P}${NP}`,
    ND
  >;
};

const METHODS: [MethodKey, HTTPMethod, number?][] = [
  ['get', 'GET'],
  ['post', 'POST'],
  ['created', 'POST', 201],
  ['accepted', 'POST', 202],
  ['put', 'PUT'],
  ['patch', 'PATCH'],
  ['del', 'DELETE'],
];

export function scope<
  BI extends AnySchema = Schema<unknown, unknown>,
  BO extends AnySchema = Schema<unknown, unknown>,
  E extends ErrorMap = typeof contractErrors,
  P extends string = '',
  D extends z.ZodType | undefined = undefined,
>(config?: {
  base?: ContractBuilder<BI, BO, E, Partial<RouteMeta>>;
  prefix?: P;
  params?: D;
}): ScopeOps<E, P, D> {
  const base = (config?.base ?? contractProcedure) as ContractBuilder<
    BI,
    BO,
    E,
    Partial<RouteMeta>
  >;
  const prefix = (config?.prefix ?? '') as P;
  const defaultParams = config?.params as D;
  const def = base['~orpc'];
  const fp = (path: SubPath<P>) => `${prefix}${path}` as HTTPPath;

  const build = (
    method: HTTPMethod,
    path: HTTPPath,
    access: AccessSpec,
    output: AnySchema,
    opts?: OpOpts,
  ) => {
    const params = opts?.params ?? defaultParams;
    const inputSchema =
      opts?.input ??
      (params || opts?.query || opts?.body || opts?.headers
        ? z.object({
            ...(params ? { params } : {}),
            ...(opts?.query ? { query: opts.query } : {}),
            ...(opts?.body ? { body: opts.body } : {}),
            ...(opts?.headers ? { headers: opts.headers } : {}),
          })
        : def.inputSchema);
    return new ContractProcedure({
      meta: mergeMeta(def.meta, {
        access: resolveAccess(access),
        ...(opts?.rateLimit !== undefined ? { rateLimit: opts.rateLimit } : {}),
      }),
      route: mergeRoute(def.route, {
        method,
        path,
        ...(opts?.status !== undefined ? { successStatus: opts.status } : {}),
        ...(opts?.outputStructure !== undefined ? { outputStructure: opts.outputStructure } : {}),
      }),
      errorMap: {
        ...def.errorMap,
        ...(opts?.errors?.length ? domainErrors(...opts.errors) : undefined),
        ...opts?.errorMap,
      },
      ...(inputSchema !== undefined ? { inputSchema } : {}),
      outputSchema: output,
    });
  };

  const makeSet = (fixed?: AccessSpec) => ({
    ...Object.fromEntries(
      METHODS.map(([k, m, st]) => [
        k,
        (
          path: SubPath<P>,
          aOrOut: AccessSpec | AnySchema,
          outOrOpts?: AnySchema | OpOpts,
          maybeOpts?: OpOpts,
        ) => {
          const opts = fixed ? (outOrOpts as OpOpts | undefined) : maybeOpts;
          return build(
            m,
            fp(path),
            fixed ?? (aOrOut as AccessSpec),
            (fixed ? aOrOut : outOrOpts) as AnySchema,
            st !== undefined ? { status: st, ...opts } : opts,
          );
        },
      ]),
    ),
    delVoid: (path: SubPath<P>, aOrOpts?: AccessSpec | OpOpts, maybeOpts?: OpOpts) =>
      build('DELETE', fp(path), fixed ?? (aOrOpts as AccessSpec), z.void(), {
        status: 204,
        ...(fixed ? (aOrOpts as OpOpts | undefined) : maybeOpts),
      }),
  });

  return {
    ...(makeSet() as Omit<ScopeOps<E, P, D>, 'access' | 'with'>),
    access: (fixed) => makeSet(fixed) as AccessOps<E, P, D>,
    with: (next) =>
      scope({
        base: (next.errors?.length ? base.errors(domainErrors(...next.errors)) : base) as never,
        prefix: `${prefix}${next.prefix ?? ''}` as `${P}${string}`,
        params: (next.params ?? defaultParams) as never,
      }) as never,
  };
}

export const {
  get,
  post,
  created,
  accepted,
  put,
  patch,
  del,
  delVoid,
  access: withAccess,
} = scope();
