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
export const unk = z.unknown();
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
  url: s.url(),
  email: s.email(),
  uuid: z.uuid(),
  n0: n.nonnegative(),
} as const;
type BaseMap = typeof BASE;
type EnumOf<Vs extends string> = z.ZodEnum<{ [K in SplitSep<Vs, '|'>]: K }>;
type ModOf<T extends z.ZodType, M extends string> = M extends ''
  ? T
  : M extends 'o'
    ? z.ZodOptional<T>
    : M extends 'n'
      ? z.ZodNullable<T>
      : M extends 'no'
        ? z.ZodOptional<z.ZodNullable<T>>
        : M extends '0' | '1'
          ? z.ZodDefault<T>
          : M extends 'n0'
            ? z.ZodDefault<z.ZodNullable<T>>
            : never;
type PrimTok<K extends string> = K extends keyof BaseMap
  ? BaseMap[K]
  : K extends `${infer B extends keyof BaseMap}no`
    ? ModOf<BaseMap[B], 'no'>
    : K extends `${infer B extends keyof BaseMap}n0`
      ? ModOf<BaseMap[B], 'n0'>
      : K extends `${infer B extends keyof BaseMap}o`
        ? ModOf<BaseMap[B], 'o'>
        : K extends `${infer B extends keyof BaseMap}n`
          ? ModOf<BaseMap[B], 'n'>
          : K extends `${infer B extends keyof BaseMap}0`
            ? ModOf<BaseMap[B], '0'>
            : K extends `${infer B extends keyof BaseMap}1`
              ? ModOf<BaseMap[B], '1'>
              : never;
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
          : Tag extends 'e'
            ? EnumOf<Arg>
            : Tag extends 'e?'
              ? z.ZodOptional<EnumOf<Arg>>
              : Tag extends 'e!'
                ? z.ZodNullable<EnumOf<Arg>>
                : Tag extends 'e!?'
                  ? z.ZodOptional<z.ZodNullable<EnumOf<Arg>>>
                  : Tag extends 'e!0'
                    ? z.ZodDefault<z.ZodNullable<EnumOf<Arg>>>
                    : Tag extends `e=${string}`
                      ? z.ZodDefault<EnumOf<Arg>>
                      : Tag extends 'ea'
                        ? z.ZodArray<EnumOf<Arg>>
                        : Tag extends 'eao'
                          ? z.ZodOptional<z.ZodArray<EnumOf<Arg>>>
                          : Tag extends 'd' | 'td'
                            ? z.ZodDefault<typeof s>
                            : Tag extends 's' | 'ne' | 'tne'
                              ? typeof s
                              : Tag extends 'so' | 'neo' | 'tneo' | 'tro'
                                ? z.ZodOptional<typeof s>
                                : Tag extends 'sn' | 'nen' | 'tnen'
                                  ? typeof sn
                                  : Tag extends 'sno' | 'neno' | 'tneno'
                                    ? z.ZodOptional<typeof sn>
                                    : Tag extends 'sn0' | 'nen0' | 'tnen0'
                                      ? z.ZodDefault<typeof sn>
                                      : Tag extends 'i' | 'n'
                                        ? typeof n
                                        : Tag extends 'io' | 'no' | 'pio'
                                          ? z.ZodOptional<typeof n>
                                          : Tag extends 'in' | 'nn'
                                            ? z.ZodNullable<typeof n>
                                            : Tag extends 'ino' | 'nno'
                                              ? z.ZodOptional<z.ZodNullable<typeof n>>
                                              : Tag extends 'in0' | 'nn0'
                                                ? z.ZodDefault<z.ZodNullable<typeof n>>
                                                : Tag extends 'id' | 'nd' | 'ci'
                                                  ? z.ZodDefault<typeof n>
                                                  : Tag extends 'sa' | 'nea'
                                                    ? typeof sa
                                                    : Tag extends 'sao' | 'neao'
                                                      ? z.ZodOptional<typeof sa>
                                                      : Tag extends 'sa0' | 'nea0'
                                                        ? z.ZodDefault<typeof sa>
                                                        : never
    : PrimTok<K>
  : typeof s;
type SpecShape<Spec extends string> = { [P in SplitSep<Spec, ','> as EntryKey<P>]: EntryVal<P> };

const mkEnum = (v: string) => z.enum(v.split('|') as [string, ...string[]]);
const applyMod = (base: z.ZodType, mod: string, k: string): z.ZodType => {
  if (!mod) return base;
  if (mod === 'o') return base.optional();
  if (mod === 'n') return base.nullable();
  if (mod === 'no') return base.nullable().optional();
  if (mod === 'n0') return base.nullable().default(null);
  if (mod === '1') return base.default(true);
  if (mod === '0') {
    if (k === 'b') return base.default(false);
    if (k === 'sa' || k === 'nea') return base.default([]);
    if (k === 'r' || k === 'sr') return base.default({});
    if (k === 'ni' || k === 'n0' || k === 'i' || k === 'n') return base.default(0);
    return base.default('');
  }
  throw new Error(`Unknown modifier: ${mod}`);
};
const rng = <N extends { min(v: number): N; max(v: number): N }>(base: N, arg: string) => {
  const [bounds, def] = arg.split('=');
  const [lo, hi] = (bounds ?? '').split('..');
  let out = base;
  if (lo) out = out.min(Number(lo));
  if (hi) out = out.max(Number(hi));
  return { out, def };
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
  if (tag === 'e') return mkEnum(arg);
  if (tag === 'e?') return mkEnum(arg).optional();
  if (tag === 'e!') return mkEnum(arg).nullable();
  if (tag === 'e!?') return mkEnum(arg).nullable().optional();
  if (tag === 'e!0') return mkEnum(arg).nullable().default(null);
  if (tag.startsWith('e=')) return mkEnum(arg).default(tag.slice(2));
  if (tag === 'ea') return arr(mkEnum(arg));
  if (tag === 'eao') return arr(mkEnum(arg)).optional();
  if (tag === 'pio') return posInt.max(Number(arg)).optional();
  if (/^(ci|[in](?:o|n|no|n0|d)?)$/.test(tag)) {
    const { out, def } = rng(tag === 'ci' ? z.coerce.number().int() : tag[0] === 'i' ? i : n, arg);
    if (tag === 'id' || tag === 'nd' || tag === 'ci') return out.default(Number(def));
    return applyMod(out, tag.slice(1), tag[0] ?? 'n');
  }
  const eq = arg.indexOf('=');
  const max = Number(eq === -1 ? arg : arg.slice(0, eq));
  const def = eq === -1 ? '' : arg.slice(eq + 1);
  if (tag === 'd' || tag === 'td') return (tag === 'td' ? tr : s).max(max).default(def);
  const sm = /^(tne|ne|tr|s|nea|sa)(no|n0|[on0]?)$/.exec(tag);
  if (sm?.[1]) {
    const base = BASE[sm[1] as 's' | 'ne' | 'tr' | 'tne' | 'sa' | 'nea'];
    return applyMod(base.max(max), sm[2] ?? '', sm[1]);
  }
  throw new Error(`Unknown schema token: ${t}`);
}

export const T = <Spec extends string, R extends z.ZodRawShape = Record<never, never>>(spec: Spec, extra?: R) => {
  const shape: Record<string, z.ZodType> = {};
  if (spec) {
    for (const part of spec.split(',')) {
      const idx = part.indexOf(':');
      shape[idx === -1 ? part : part.slice(0, idx)] = idx === -1 ? s : parseFieldType(part.slice(idx + 1));
    }
  }
  return z.object(extra ? { ...shape, ...extra } : shape) as z.ZodObject<Omit<SpecShape<Spec>, keyof R> & R>;
};
export const TS = <Spec extends string, R extends z.ZodRawShape = Record<never, never>>(spec: Spec, extra?: R) =>
  T(spec, extra).strict();
export const E = <S extends string>(csv: S) => z.enum(csv.split(',') as SplitTuple<S>);
export const L = <S extends string>(csv: S): Readonly<SplitTuple<S>> => csv.split(',') as SplitTuple<S>;
export const F = <S extends string, V extends z.ZodType>(csv: S, schema: V) =>
  Object.fromEntries(csv.split(',').map((k) => [k, schema])) as Record<SplitSep<S, ','>, V>;

export function patchOf<Shape extends z.ZodRawShape>(schema: z.ZodObject<Shape>) {
  const shape: Record<string, z.ZodType> = {};
  for (const [k, v] of Object.entries(schema.shape)) {
    shape[k] = (v instanceof z.ZodDefault ? (v.unwrap() as z.ZodType) : (v as z.ZodType)).optional();
  }
  return z.object(shape) as z.ZodObject<{
    [K in keyof Shape]: z.ZodOptional<Shape[K] extends z.ZodDefault<infer U> ? U : Shape[K]>;
  }>;
}

export interface ParsedUrl {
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
export function utf8Bytes(value: string): number {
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
  textBytes: 1 * MiB,
  imageBytes: 5 * MiB,
  pdfBytes: 10 * MiB,
  filenameChars: 120,
  messageBytes: 64 * KiB,
  bodyBytes: 16 * MiB,
} as const;
export const chatAttachmentInputSchema = obj({
  filename: s.min(1, '附件文件名不能为空'),
  dataBase64: s.min(1, '附件内容不能为空'),
}).strict();
export const chatAttachmentInputsSchema = arr(chatAttachmentInputSchema).max(
  ATTACHMENT_LIMITS.count,
  `每条消息最多 ${ATTACHMENT_LIMITS.count} 个附件`,
);
