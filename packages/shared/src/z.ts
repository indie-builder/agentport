import { z } from 'zod';

type SplitSep<S extends string, Sep extends string, Acc extends string = never> = S extends ''
  ? Acc
  : S extends `${infer H}${Sep}${infer T}`
    ? SplitSep<T, Sep, Acc | H>
    : Acc | S;
type SplitTuple<S extends string, Acc extends string[] = []> = S extends `${infer H},${infer T}`
  ? SplitTuple<T, [...Acc, H]>
  : [...Acc, S];

export const s = z.string();
export const sn = s.nullable();
export const ne = s.min(1);
export const tr = s.trim();
export const tne = tr.min(1);
export const b = z.boolean();
export const n = z.number();
export const i = n.int();
export const nnInt = i.nonnegative();
export const posInt = i.positive();
export const safeNn = nnInt.safe();
export const iso = z.iso.datetime();
const unk = z.unknown();
export const srec = z.record(s, s);
export const arr = z.array;
export const sa = arr(s);
export const lit = z.literal;
export const en = z.enum;
export const obj = z.object;
export const sobj = z.strictObject;
export const du = z.discriminatedUnion;
export function rec(): z.ZodRecord<typeof s, typeof unk>;
export function rec<V extends z.ZodType>(v: V): z.ZodRecord<typeof s, V>;
export function rec(v: z.ZodType = unk) {
  return z.record(s, v);
}
export type Inf<T extends z.ZodType> = z.infer<T>;

const r = rec();
const BASE = {
  s,
  ne,
  tr,
  tne,
  b,
  n,
  i,
  ni: nnInt,
  pi: posInt,
  sf: safeNn,
  iso,
  u: unk,
  sa,
  nea: arr(ne),
  sr: srec,
  r,
  sha: s.regex(/^[a-f0-9]{64}$/),
  url: z.url(),
  email: z.email(),
  uuid: z.uuid(),
  n0: n.nonnegative(),
} as const;
type BaseMap = typeof BASE;
type EnumOf<Vs extends string> = z.ZodEnum<{ [K in SplitSep<Vs, '|'>]: K }>;
type ModMap<T extends z.ZodType> = {
  '': T;
  o: z.ZodOptional<T>;
  n: z.ZodNullable<T>;
  no: z.ZodOptional<z.ZodNullable<T>>;
  '0': z.ZodDefault<T>;
  '1': z.ZodDefault<T>;
  n0: z.ZodDefault<z.ZodNullable<T>>;
};
type Suffix<K extends string, M extends Record<string, z.ZodType>> = K extends keyof M
  ? M[K]
  : K extends `${infer B extends keyof M & string}no`
    ? ModMap<M[B]>['no']
    : K extends `${infer B extends keyof M & string}n0`
      ? ModMap<M[B]>['n0']
      : K extends `${infer B extends keyof M & string}o`
        ? ModMap<M[B]>['o']
        : K extends `${infer B extends keyof M & string}n`
          ? ModMap<M[B]>['n']
          : K extends `${infer B extends keyof M & string}0`
            ? ModMap<M[B]>['0']
            : K extends `${infer B extends keyof M & string}1`
              ? ModMap<M[B]>['1']
              : never;
type EnumMap<A extends string> = {
  e: EnumOf<A>;
  'e?': z.ZodOptional<EnumOf<A>>;
  'e!': z.ZodNullable<EnumOf<A>>;
  'e!?': z.ZodOptional<z.ZodNullable<EnumOf<A>>>;
  'e!0': z.ZodDefault<z.ZodNullable<EnumOf<A>>>;
  ea: z.ZodArray<EnumOf<A>>;
  eao: z.ZodOptional<z.ZodArray<EnumOf<A>>>;
};
type SizedMap = {
  s: typeof s;
  ne: typeof s;
  tne: typeof s;
  tr: typeof s;
  i: typeof n;
  n: typeof n;
  sa: typeof sa;
  nea: typeof sa;
  d: z.ZodDefault<typeof s>;
  td: z.ZodDefault<typeof s>;
  id: z.ZodDefault<typeof n>;
  nd: z.ZodDefault<typeof n>;
  ci: z.ZodDefault<typeof n>;
  pio: z.ZodOptional<typeof n>;
};
type EntryKey<P extends string> = P extends `${infer K}:${string}` ? K : P;
type EntryVal<P extends string> = P extends `${string}:${infer K}`
  ? K extends `${infer Tag}:${infer Arg}`
    ? Tag extends 'l'
      ? z.ZodLiteral<Arg>
      : Tag extends 'ln'
        ? Arg extends `${infer V extends number}`
          ? z.ZodLiteral<V>
          : never
        : Tag extends 'lb'
          ? Arg extends `${infer V extends boolean}`
            ? z.ZodLiteral<V>
            : never
          : Tag extends keyof EnumMap<Arg>
            ? EnumMap<Arg>[Tag]
            : Tag extends `e=${string}`
              ? z.ZodDefault<EnumOf<Arg>>
              : Suffix<Tag, SizedMap>
    : Suffix<K, BaseMap>
  : typeof s;
type SpecShape<Spec extends string> = { [P in SplitSep<Spec, ','> as EntryKey<P>]: EntryVal<P> };

const mkEnum = (v: string) => z.enum(v.split('|') as [string, ...string[]]);
const MODS: Record<string, (base: z.ZodType, k: string) => z.ZodType> = {
  '': (b0) => b0,
  o: (b0) => b0.optional(),
  n: (b0) => b0.nullable(),
  no: (b0) => b0.nullable().optional(),
  n0: (b0) => b0.nullable().default(null),
  '1': (b0) => b0.default(true),
  '0': (b0, k) =>
    b0.default(
      k === 'b'
        ? false
        : k === 'sa' || k === 'nea'
          ? []
          : k === 'r' || k === 'sr'
            ? {}
            : /^(n0|ni|i|n)$/.test(k)
              ? 0
              : '',
    ),
};
const applyMod = (base: z.ZodType, mod: string, k: string): z.ZodType => {
  const fn = MODS[mod];
  if (!fn) throw new Error(`Unknown modifier: ${mod}`);
  return fn(base, k);
};
const ENUM_MODS: Record<string, (e: z.ZodType) => z.ZodType> = {
  e: (e) => e,
  'e?': (e) => e.optional(),
  'e!': (e) => e.nullable(),
  'e!?': (e) => e.nullable().optional(),
  'e!0': (e) => e.nullable().default(null),
  ea: (e) => arr(e),
  eao: (e) => arr(e).optional(),
};
function parseFieldType(t: string): z.ZodType {
  const ci = t.indexOf(':');
  if (ci === -1) {
    if (t in BASE) return BASE[t as keyof BaseMap];
    const m = /^(n0|ne|tr|tne|ni|pi|sf|iso|sa|nea|sr|sha|url|email|uuid|[sbniur])(no|n0|[on01])$/.exec(t);
    if (m?.[1] && m[2]) return applyMod(BASE[m[1] as keyof BaseMap], m[2], m[1]);
    throw new Error(`Unknown schema token: ${t}`);
  }
  const tag = t.slice(0, ci);
  const arg = t.slice(ci + 1);
  if (tag === 'l') return z.literal(arg);
  if (tag === 'ln') return z.literal(Number(arg));
  if (tag === 'lb') return z.literal(arg === 'true');
  const em = ENUM_MODS[tag];
  if (em) return em(mkEnum(arg));
  if (tag.startsWith('e=')) return mkEnum(arg).default(tag.slice(2));
  if (tag === 'pio') return posInt.max(Number(arg)).optional();
  if (/^(ci|[in](?:o|n|no|n0|d)?)$/.test(tag)) {
    const [bounds = '', def] = arg.split('=');
    const [lo, hi] = bounds.split('..');
    let out = tag === 'ci' ? z.coerce.number().int() : tag[0] === 'i' ? i : n;
    if (lo) out = out.min(Number(lo));
    if (hi) out = out.max(Number(hi));
    return tag === 'id' || tag === 'nd' || tag === 'ci'
      ? out.default(Number(def))
      : applyMod(out, tag.slice(1), tag[0] ?? 'n');
  }
  const eq = arg.indexOf('=');
  const max = Number(eq === -1 ? arg : arg.slice(0, eq));
  if (tag === 'd' || tag === 'td') return (tag === 'td' ? tr : s).max(max).default(eq === -1 ? '' : arg.slice(eq + 1));
  const sm = /^(tne|ne|tr|s|nea|sa)(no|n0|[on0]?)$/.exec(tag);
  if (sm?.[1]) return applyMod(BASE[sm[1] as 's' | 'ne' | 'tr' | 'tne' | 'sa' | 'nea'].max(max), sm[2] ?? '', sm[1]);
  throw new Error(`Unknown schema token: ${t}`);
}

function buildShape(spec: string, extra?: z.ZodRawShape): z.ZodRawShape {
  const shape: Record<string, z.ZodType> = {};
  if (spec) {
    for (const part of spec.split(',')) {
      const idx = part.indexOf(':');
      shape[idx === -1 ? part : part.slice(0, idx)] = idx === -1 ? s : parseFieldType(part.slice(idx + 1));
    }
  }
  return extra ? { ...shape, ...extra } : shape;
}
export const T = <Spec extends string, R extends z.ZodRawShape = Record<never, never>>(spec: Spec, extra?: R) =>
  z.object(buildShape(spec, extra)) as z.ZodObject<Omit<SpecShape<Spec>, keyof R> & R>;
export const TS = <Spec extends string, R extends z.ZodRawShape = Record<never, never>>(spec: Spec, extra?: R) =>
  z.strictObject(buildShape(spec, extra)) as z.ZodObject<Omit<SpecShape<Spec>, keyof R> & R, z.core.$strict>;
export const E = <S extends string>(csv: S) => z.enum(csv.split(',') as SplitTuple<S>);
export const L = <S extends string>(csv: S): Readonly<SplitTuple<S>> => csv.split(',') as SplitTuple<S>;
export const F = <S extends string, V extends z.ZodType>(csv: S, schema: V) =>
  Object.fromEntries(csv.split(',').map((k) => [k, schema])) as Record<SplitSep<S, ','>, V>;

export function patchOf<Shape extends z.ZodRawShape>(schema: z.ZodObject<Shape>) {
  const shape: Record<string, z.ZodType> = Object.fromEntries(
    Object.entries(schema.shape).map(([k, v]) => [
      k,
      (v instanceof z.ZodDefault ? (v.unwrap() as z.ZodType) : (v as z.ZodType)).optional(),
    ]),
  );
  return z.object(shape) as z.ZodObject<{
    [K in keyof Shape]: z.ZodOptional<Shape[K] extends z.ZodDefault<infer U> ? U : Shape[K]>;
  }>;
}

interface ParsedUrl {
  username: string;
  password: string;
  hostname: string;
  protocol: string;
  toString(): string;
}
declare const URL: new (value: string) => ParsedUrl;
export const hasEmbeddedCredentials = (url: ParsedUrl): boolean => Boolean(url.username || url.password);
export const parseUrl = (value: string): ParsedUrl | null => {
  try {
    return new URL(value);
  } catch {
    return null;
  }
};
const gBuf = (globalThis as { Buffer?: { byteLength(value: string, encoding?: string): number } }).Buffer;
export function utf8Bytes(value: string): number {
  if (gBuf) return gBuf.byteLength(value, 'utf8');
  let bytes = 0;
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return bytes;
}

export const PAGE_LIMIT_DEFAULT = 50;
export const PAGE_LIMIT_MAX = 100;
export const ADMIN_PAGE_LIMIT_MAX = 200;
export const cursorQuerySchema = (options?: { max?: number; default?: number }) =>
  obj({
    cursor: ne.max(16384).optional(),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(options?.max ?? PAGE_LIMIT_MAX)
      .default(options?.default ?? PAGE_LIMIT_DEFAULT),
  });

export const resolvedRuntimeEnvironmentSchema = T('environmentId,environmentName,versionId,imageId');
export type ResolvedRuntimeEnvironment = Inf<typeof resolvedRuntimeEnvironmentSchema>;
export const mcpToolSummarySchema = T('name,title:so,description:so,inputSchema:ro,outputSchema:ro');
export type McpToolSummary = Inf<typeof mcpToolSummarySchema>;
export const agentResourceVersionSchema = T('id,name,updatedAt');
export const agentResourceVersionsSchema = obj({
  ...F('servers,skills,plugins,subAgents', arr(agentResourceVersionSchema)),
  runtimeEnvironment: T('id,name,versionId:sn').nullable(),
});
export type AgentResourceVersions = Inf<typeof agentResourceVersionsSchema>;

const ERROR_SPEC =
  'INVALID_INPUT|400|0|根据出错字段和校验明细修正请求。;INVALID_URL|400|0|检查地址格式和可达性，改用当前环境允许的地址。;INVALID_REFERENCE|400|0|重新查询被引用的资源，换成当前操作可用的引用。;UNAUTHORIZED|401|0|重新认证并更新请求凭证。;FORBIDDEN|403|0|核对当前身份的角色和资源权限，必要时申请授权。;NOT_FOUND|404|0|刷新资源列表，按资源类别和标识核对对象是否存在且可访问。;CONFLICT|409|0|查询已有记录和当前状态，解决冲突后再提交。;CONFLICT_STALE|409|0|读取最新版本并合并变更后重新提交。;IDEMPOTENCY_KEY_CONFLICT|422|0|同一 Idempotency-Key 不能用于不同的请求参数，请更换新的幂等键或恢复原参数。;IDEMPOTENCY_IN_PROGRESS|409|1|同一幂等键的请求正在处理中，请稍后使用相同参数重试。;PAYLOAD_TOO_LARGE|413|0|根据大小限制缩减内容、减少所选条目或分批提交。;UNSUPPORTED_MEDIA_TYPE|415|0|按接口支持的格式转换内容并设置对应的媒体类型。;RATE_LIMITED|429|1|等待响应指定的时长后重试，未指定时逐步延长等待时间。;AGENT_DISABLED|409|0|改用已启用的智能体，或请管理员核实后启用当前智能体。;AGENT_BUDGET_EXCEEDED|409|0|核对该智能体的用量和预算，申请调整额度或等待额度恢复。;BUDGET_EXCEEDED|409|0|查看本次操作受限的预算和用量，申请增加额度或等待额度恢复。;CONTENT_BLOCKED|403|0|根据内容策略移除或脱敏受限内容，必要时请管理员核对规则。;CONTENT_APPROVAL_REQUIRED|409|0|查找对应审批并等待处理，通过后按审批结果继续。;EVAL_RUN_IN_PROGRESS|409|0|查询正在进行的评估，等待其结束后再发起。;BASE_MISMATCH|400|0|核对当前绑定的知识库，从该库重新选择目标资源。;BASE_DISABLED|409|0|改用已启用的知识库，或请管理员核实后启用当前知识库。;VERSION_NOT_CURRENT|409|0|重新查询当前有效版本，使用最新的版本标识。;INTERNAL_ERROR|500|0|凭请求标识查询服务日志，核对操作结果并定位故障。;RESPONSE_INVALID|500|0|凭请求标识查询服务日志，修正响应中不符合接口契约的字段。;SERVICE_UNAVAILABLE|503|0|检查依赖服务和任务积压，恢复后先确认原操作的结果。;UPSTREAM_FAILED|502|0|凭请求标识排查上游故障，确认原操作是否已经执行。' as const;
type ExtractKeys<S extends string, Acc extends string = never> = S extends `${infer H};${infer R}`
  ? ExtractKeys<R, Acc | (H extends `${infer K}|${string}` ? K : never)>
  : Acc | (S extends `${infer K}|${string}` ? K : never);
export type ErrorCode = ExtractKeys<typeof ERROR_SPEC>;
export const ERROR_META = Object.fromEntries(
  ERROR_SPEC.split(';').map((row) => {
    const [code, status, retry, hint] = row.split('|');
    return [code, { status: Number(status), retryable: retry === '1', hint }];
  }),
) as Record<ErrorCode, { readonly status: number; readonly retryable: boolean; readonly hint: string }>;
export const errorCodeSchema = en(Object.keys(ERROR_META) as [ErrorCode, ...ErrorCode[]]);

export const runStatusSchema = E('queued,running,succeeded,failed,cancelled,timeout');
export const terminalRunStatusSchema = runStatusSchema.extract(['succeeded', 'failed', 'cancelled', 'timeout']);
export const runErrorKindSchema = E('cancelled,timeout,sandbox,agent,infra');
export const wireFailureKindSchema = runErrorKindSchema.extract(['agent', 'infra', 'cancelled']);

const KiB = 1024;
const MiB = 1024 * KiB;
export const ATTACHMENT_LIMITS = {
  count: 5,
  totalBytes: 10 * MiB,
  textBytes: MiB,
  imageBytes: 5 * MiB,
  pdfBytes: 10 * MiB,
  filenameChars: 120,
  messageBytes: 64 * KiB,
  bodyBytes: 16 * MiB,
} as const;
export const chatAttachmentInputSchema = sobj({
  filename: s.min(1, '附件文件名不能为空'),
  dataBase64: s.min(1, '附件内容不能为空'),
});
export const chatAttachmentInputsSchema = arr(chatAttachmentInputSchema).max(
  ATTACHMENT_LIMITS.count,
  `每条消息最多 ${ATTACHMENT_LIMITS.count} 个附件`,
);
export const chatAttachmentIdsSchema = arr(z.uuid('附件 id 必须是 UUID')).max(
  ATTACHMENT_LIMITS.count,
  `每条消息最多 ${ATTACHMENT_LIMITS.count} 个附件`,
);
