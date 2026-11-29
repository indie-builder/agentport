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

export const o = z.object;
export const zs = z.string();
export const zn = z.number();
export const zi = zn.int();
export const zb = z.boolean();
export const zns = zs.nullable();
export const zos = zs.optional();
export const zsa = z.array(zs);
export const zr = z.record(zs, z.unknown());

export {
  bf,
  boolQuery,
  intf as zif,
  keysMask,
  nf as znf,
  nsf,
  osf,
  patchSchema as patchOf,
  sf,
} from '@agentport/shared';

export const reqId = zs.min(1);
export const emptyInput = o({});
export const okOutput = o({ ok: z.literal(true) });
export const trimStr = (max: number) => zs.trim().min(1).max(max);
export const itemsOf = <T extends z.ZodType>(item: T) => o({ items: z.array(item) });
export const paged = s.cursorPageSchema;
export const pageQ = s.pageQuerySchema;
export const statusBody = <const N extends number, T extends z.ZodType>(status: N, body: T) =>
  o({ status: z.literal(status), body });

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
export type Methods<E extends ErrorMap, P extends string, D, Prefix extends unknown[] = []> = {
  [K in MethodKey]: <O extends AnySchema, const T extends OpOpts = Empty>(
    path: SubPath<P>,
    ...args: [...Prefix, output: O, opts?: T]
  ) => Proc<E, D, O, T>;
} & {
  delVoid: <const T extends OpOpts = Empty>(
    path: SubPath<P>,
    ...args: [...Prefix, opts?: T]
  ) => Proc<E, D, z.ZodVoid, T>;
};
export type ScopeOps<
  E extends ErrorMap,
  P extends string,
  D extends z.ZodType | undefined,
> = Methods<E, P, D, [AccessSpec]> & {
  access: (fixed: AccessSpec) => Methods<E, P, D>;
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

const METHODS: Record<MethodKey, [HTTPMethod, number?]> = {
  get: ['GET'],
  post: ['POST'],
  created: ['POST', 201],
  accepted: ['POST', 202],
  put: ['PUT'],
  patch: ['PATCH'],
  del: ['DELETE'],
};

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
    const inputShape = {
      ...(params && { params }),
      ...(opts?.query && { query: opts.query }),
      ...(opts?.body && { body: opts.body }),
      ...(opts?.headers && { headers: opts.headers }),
    };
    const inputSchema =
      opts?.input ?? (Object.keys(inputShape).length > 0 ? o(inputShape) : def.inputSchema);
    return new ContractProcedure({
      meta: mergeMeta(def.meta, {
        access: typeof access === 'string' ? { kind: 'permission', permissionId: access } : access,
        ...(opts?.rateLimit !== undefined && { rateLimit: opts.rateLimit }),
      }),
      route: mergeRoute(def.route, {
        method,
        path,
        ...(opts?.status !== undefined && { successStatus: opts.status }),
        ...(opts?.outputStructure !== undefined && { outputStructure: opts.outputStructure }),
      }),
      errorMap: {
        ...def.errorMap,
        ...(opts?.errors?.length ? domainErrors(...opts.errors) : undefined),
        ...opts?.errorMap,
      },
      ...(inputSchema !== undefined && { inputSchema }),
      outputSchema: output,
    });
  };

  const makeSet = (fixed?: AccessSpec) => ({
    ...Object.fromEntries(
      (Object.entries(METHODS) as [MethodKey, [HTTPMethod, number?]][]).map(([k, [m, st]]) => [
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
    ...(makeSet() as Methods<E, P, D, [AccessSpec]>),
    access: (fixed) => makeSet(fixed) as Methods<E, P, D>,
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
