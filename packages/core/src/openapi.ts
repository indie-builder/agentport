import { slugSchema } from '@agentport/shared';
import { parse as parseYaml } from 'yaml';
import { fail, invalidInput } from './errors.js';
import { stripBom } from './official-files.js';
import { isRecord } from './record.js';

type OpenApiCtx = { root: Record<string, unknown>; warnings: string[] };
const [MAX_DEPTH, MAX_ALL_OF_BRANCHES, MAX_OPERATIONS, MAX_DESCRIPTION, MAX_NAME] = [
  32, 256, 200, 1000, 64,
];
const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
const warn = (ctx: OpenApiCtx, msg: string) => ctx.warnings.push(msg);

function resolvePointer(root: unknown, ref: string) {
  let cur: unknown = root;
  for (const seg of ref.slice(2).split('/')) {
    const key = seg.replace(/~1/g, '/').replace(/~0/g, '~');
    if (Array.isArray(cur)) {
      const idx = Number(key);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else if (isRecord(cur) && Object.hasOwn(cur, key)) cur = cur[key];
    else return undefined;
  }
  return cur;
}

function resolveLocalRef(
  ref: string,
  ctx: OpenApiCtx,
  label: string,
  seen: Set<string>,
  cycleDesc: string,
) {
  if (!ref.startsWith('#/')) return void warn(ctx, `${label}引用了外部 $ref（${ref}），已跳过`);
  if (seen.has(ref)) return void warn(ctx, `${label}的 $ref ${cycleDesc}（${ref}），已跳过`);
  const target = resolvePointer(ctx.root, ref);
  if (target === undefined) warn(ctx, `${label}的 $ref 无法解析（${ref}），已跳过`);
  return target;
}

function resolveNode(
  node: unknown,
  ctx: OpenApiCtx,
  label: string,
): Record<string, unknown> | undefined {
  let cur = node;
  const seen = new Set<string>();
  for (let depth = 0; isRecord(cur); depth += 1) {
    if (typeof cur.$ref !== 'string') return cur;
    if (depth >= MAX_DEPTH)
      return void warn(ctx, `${label}的 $ref 存在循环或层级过深（${cur.$ref}），已跳过`);
    const target = resolveLocalRef(cur.$ref, ctx, label, seen, '存在循环或层级过深');
    if (target === undefined) return undefined;
    seen.add(cur.$ref);
    cur = target;
  }
  return undefined;
}

function convertSchema(
  node: unknown,
  ctx: OpenApiCtx,
  label: string,
  refStack: Set<string>,
  depth: number,
): Record<string, unknown> | undefined {
  if (depth > MAX_DEPTH) return void warn(ctx, `${label}的 schema 嵌套过深，已省略`);
  if (!isRecord(node)) return undefined;
  if (typeof node.$ref === 'string') {
    const target = resolveLocalRef(node.$ref, ctx, label, refStack, '存在循环');
    if (target === undefined) return undefined;
    refStack.add(node.$ref);
    const converted = convertSchema(target, ctx, label, refStack, depth + 1);
    refStack.delete(node.$ref);
    return converted;
  }
  const out: Record<string, unknown> = {};
  const sub = (val: unknown, suffix: string) =>
    convertSchema(val, ctx, `${label}${suffix}`, refStack, depth + 1);
  const subList = (items: unknown[], suffix: string) =>
    items.flatMap((item) => {
      const entry = sub(item, suffix);
      return entry ? [entry] : [];
    });
  if (
    typeof node.type === 'string' ||
    (Array.isArray(node.type) && node.type.every((i) => typeof i === 'string'))
  )
    out.type = node.type;
  for (const key of ['format', 'description'] as const)
    if (typeof node[key] === 'string') out[key] = node[key];
  if (Array.isArray(node.enum)) out.enum = node.enum;
  if (Object.hasOwn(node, 'default')) out.default = node.default;
  if (typeof node.nullable === 'boolean') out.nullable = node.nullable;
  if (Array.isArray(node.required)) {
    const req = node.required.filter((i): i is string => typeof i === 'string');
    if (req.length > 0) out.required = req;
  }
  if (isRecord(node.properties)) {
    const props: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node.properties)) {
      const entry = sub(v, `.${k}`);
      if (entry) props[k] = entry;
    }
    out.properties = props;
  }
  if (isRecord(node.items)) {
    const entry = sub(node.items, '[]');
    if (entry) out.items = entry;
  } else if (Array.isArray(node.items)) out.items = subList(node.items, '[]');
  for (const kw of ['allOf', 'anyOf', 'oneOf'] as const)
    if (Array.isArray(node[kw])) out[kw] = subList(node[kw], `.${kw}`);
  if (isRecord(node.not)) {
    const entry = sub(node.not, '.not');
    if (entry) out.not = entry;
  }
  if (typeof node.additionalProperties === 'boolean')
    out.additionalProperties = node.additionalProperties;
  else if (isRecord(node.additionalProperties)) {
    const entry = sub(node.additionalProperties, '.additionalProperties');
    if (entry) out.additionalProperties = entry;
  }
  return out;
}

function bodyObjectSchema(node: unknown, ctx: OpenApiCtx, label: string, bodyRequired: boolean) {
  const schema = resolveNode(node, ctx, label);
  if (!schema) return undefined;
  const rootRef = isRecord(node) && typeof node.$ref === 'string' ? node.$ref : undefined;
  const sources: Record<string, unknown>[] = [];
  const pending = [
    { node: schema as unknown, depth: 0, refs: rootRef ? new Set([rootRef]) : new Set<string>() },
  ];
  for (let expanded = 0; pending.length > 0; ) {
    const entry = pending.shift();
    if (!entry) break;
    const ref =
      isRecord(entry.node) && typeof entry.node.$ref === 'string' ? entry.node.$ref : undefined;
    if (
      entry.depth > MAX_DEPTH ||
      (ref !== undefined && entry.refs.has(ref)) ||
      expanded >= MAX_ALL_OF_BRANCHES
    ) {
      warn(ctx, `${label}存在循环或层级过深的 allOf，已跳过其余分支`);
      break;
    }
    expanded += 1;
    const resolved = resolveNode(entry.node, ctx, label);
    if (!resolved) continue;
    if (resolved.anyOf !== undefined || resolved.oneOf !== undefined)
      return void warn(ctx, `${label}包含 anyOf/oneOf 组合，无法可靠展开，未生成 body 参数`);
    if (sources.includes(resolved)) continue;
    sources.push(resolved);
    if (Array.isArray(resolved.allOf)) {
      const path = ref === undefined ? entry.refs : new Set(entry.refs).add(ref);
      for (const branch of resolved.allOf)
        pending.push({ node: branch, depth: entry.depth + 1, refs: path });
    }
  }
  if (!sources.some((src) => isRecord(src.properties)) && schema.type !== 'object')
    return void warn(ctx, `${label}不是 object，未生成 body 参数`);
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const source of sources) {
    if (isRecord(source.properties)) {
      for (const [key, value] of Object.entries(source.properties)) {
        const entry = convertSchema(value, ctx, `${label}.${key}`, new Set(), 0);
        if (!entry) continue;
        const previous = properties[key];
        if (isRecord(previous)) {
          properties[key] = { ...previous, ...entry };
          warn(ctx, `请求体属性「${key}」在多个 allOf 分支中重复，已合并（后者覆盖同名键）`);
        } else properties[key] = entry;
      }
    }
    if (Array.isArray(source.required))
      for (const item of source.required) if (typeof item === 'string') required.push(item);
  }
  return { properties, required: bodyRequired ? required : [] };
}

function isObjectRoot(schema: Record<string, unknown>): boolean {
  if (schema.type === 'object' || isRecord(schema.properties)) return true;
  for (const kw of ['allOf', 'anyOf', 'oneOf'] as const)
    if (Array.isArray(schema[kw]))
      return schema[kw].length > 0 && schema[kw].every((b) => isRecord(b) && isObjectRoot(b));
  return false;
}

interface ImportedHttpTool {
  name: string;
  description: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  pathTemplate: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown> | null | undefined;
  paramsIn: 'query' | 'body';
  approvalMode: 'allow' | 'ask' | 'deny';
}
export interface ParsedOpenApi {
  tools: ImportedHttpTool[];
  warnings: string[];
}

interface OpenApiDialect {
  paramSchema: (parameter: Record<string, unknown>) => unknown;
  hasReadBody: (operation: Record<string, unknown>) => boolean;
  readRequestBody: (
    op: Record<string, unknown>,
    body: Record<string, unknown> | undefined,
    ctx: OpenApiCtx,
    label: string,
  ) => { schema: unknown; required: boolean } | undefined;
  pickResponseStatus: (responses: Record<string, unknown>) => string | undefined;
  responseSchemaSource: (response: Record<string, unknown>) => unknown;
}

const OAS3_DIALECT: OpenApiDialect = {
  paramSchema: (p) => p.schema,
  hasReadBody: (op) => op.requestBody !== undefined,
  readRequestBody(op, _body, ctx, label) {
    const resolved = resolveNode(op.requestBody, ctx, `${label}的请求体`);
    if (!resolved) return undefined;
    const content = resolved.content;
    if (!isRecord(content) || !Object.hasOwn(content, 'application/json'))
      return void warn(ctx, `${label}缺少 application/json 请求体，未生成 body 参数`);
    const media = content['application/json'];
    if (!isRecord(media) || media.schema === undefined)
      return void warn(ctx, `${label}的 application/json 请求体缺少 schema，未生成 body 参数`);
    return { schema: media.schema, required: resolved.required === true };
  },
  pickResponseStatus: (r) =>
    ['200', '201'].find((k) => Object.hasOwn(r, k)) ??
    Object.keys(r).find((k) => /^2\d\d$/.test(k)) ??
    (Object.hasOwn(r, 'default') ? 'default' : undefined),
  responseSchemaSource: (r) =>
    isRecord(r.content) && isRecord(r.content['application/json'])
      ? r.content['application/json'].schema
      : undefined,
};
const OAS2_DIALECT: OpenApiDialect = {
  paramSchema: (p) => p,
  hasReadBody: () => false,
  readRequestBody: (_op, body) =>
    body ? { schema: body.schema, required: body.required === true } : undefined,
  pickResponseStatus: (r) => (Object.hasOwn(r, '200') ? '200' : undefined),
  responseSchemaSource: (r) => r.schema,
};

function parseDoc(text: string): Record<string, unknown> {
  const body = stripBom(text);
  let root: unknown;
  try {
    root = JSON.parse(body);
  } catch {
    try {
      root = parseYaml(body);
    } catch {
      invalidInput('无法解析 OpenAPI 文档：不是合法的 JSON 或 YAML', 'openapi');
    }
  }
  if (!isRecord(root)) invalidInput('OpenAPI 文档顶层必须是对象', 'openapi');
  return root;
}
const readDialect = (root: Record<string, unknown>) =>
  typeof root.openapi === 'string' && root.openapi.startsWith('3.')
    ? OAS3_DIALECT
    : root.swagger === '2.0'
      ? OAS2_DIALECT
      : invalidInput('仅支持 OpenAPI 3.x 或 Swagger 2.0 文档', 'openapi');
const readParameters = (value: unknown, ctx: OpenApiCtx, label: string) =>
  Array.isArray(value)
    ? value.flatMap((e) => {
        const r = resolveNode(e, ctx, `${label}的参数`);
        return r ? [r] : [];
      })
    : [];

function uniqueName(source: string, used: Set<string>, warnings: string[]) {
  const cleaned =
    source
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^[-_]+/, '')
      .slice(0, MAX_NAME)
      .replace(/[-_]+$/, '') || 'tool';
  const base = slugSchema.safeParse(cleaned).success ? cleaned : 'tool';
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  for (let index = 2; ; index += 1) {
    const suffix = `-${index}`;
    const candidate = `${base.slice(0, MAX_NAME - suffix.length).replace(/[-_]+$/, '')}${suffix}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      warnings.push(`工具名「${base}」重复，已改为「${candidate}」`);
      return candidate;
    }
  }
}

type ParamBuildState = {
  ctx: OpenApiCtx;
  dialect: OpenApiDialect;
  label: string;
  isRead: boolean;
  pathProperties: Record<string, unknown>;
  payloadProperties: Record<string, unknown>;
  required: string[];
  bodyParameter?: Record<string, unknown>;
};

function paramSchemaOf(s: ParamBuildState, p: Record<string, unknown>, name: string) {
  const converted = convertSchema(
    s.dialect.paramSchema(p),
    s.ctx,
    `${s.label}.${name}`,
    new Set(),
    0,
  ) ?? { type: 'string' };
  if (typeof p.description === 'string' && typeof converted.description !== 'string')
    converted.description = p.description;
  return converted;
}
const ignoreUnmodeled = (s: ParamBuildState, p: Record<string, unknown>, name: string) =>
  warn(s.ctx, `${s.label}的 ${String(p.in)} 参数「${name}」未建模，已忽略`);
const PARAM_HANDLERS: Record<
  string,
  (s: ParamBuildState, p: Record<string, unknown>, name: string) => void
> = {
  path: (s, p, name) => {
    s.pathProperties[name] = paramSchemaOf(s, p, name);
    s.required.push(name);
  },
  query: (s, p, name) => {
    if (!s.isRead)
      return void warn(s.ctx, `${s.label}的 query 参数「${name}」在 body 模式下无法表达，已忽略`);
    s.payloadProperties[name] = paramSchemaOf(s, p, name);
    if (p.required === true) s.required.push(name);
  },
  header: ignoreUnmodeled,
  cookie: ignoreUnmodeled,
  body: (s, p) => {
    s.bodyParameter = p;
  },
};

function buildTool(
  path: string,
  method: (typeof HTTP_METHODS)[number],
  operation: Record<string, unknown>,
  itemParameters: Record<string, unknown>[],
  ctx: OpenApiCtx,
  used: Set<string>,
  dialect: OpenApiDialect,
): ImportedHttpTool | undefined {
  const upper = method.toUpperCase() as ImportedHttpTool['method'];
  const name = uniqueName(
    (typeof operation.operationId === 'string' ? operation.operationId : '') || `${method}_${path}`,
    used,
    ctx.warnings,
  );
  const label = `工具「${name}」`;
  const merged = new Map<string, Record<string, unknown>>();
  for (const p of [...itemParameters, ...readParameters(operation.parameters, ctx, label)])
    if (typeof p.in === 'string' && typeof p.name === 'string') merged.set(`${p.in}:${p.name}`, p);
  const isRead = method === 'get' || method === 'delete';
  const state: ParamBuildState = {
    ctx,
    dialect,
    label,
    isRead,
    pathProperties: {},
    payloadProperties: {},
    required: [],
  };
  for (const p of merged.values()) {
    const paramName = typeof p.name === 'string' ? p.name : '';
    const loc = typeof p.in === 'string' ? p.in : '';
    if (!paramName) continue;
    const handler = Object.hasOwn(PARAM_HANDLERS, loc) ? PARAM_HANDLERS[loc] : undefined;
    if (handler) handler(state, p, paramName);
    else warn(ctx, `${label}的 ${loc} 参数「${paramName}」未支持，已忽略`);
  }
  if (isRead) {
    if (dialect.hasReadBody(operation)) warn(ctx, `${label}的 ${upper} 请求体已忽略`);
    if (state.bodyParameter) warn(ctx, `${label}的 body 参数已忽略`);
  } else {
    const reqBody = dialect.readRequestBody(operation, state.bodyParameter, ctx, label);
    const body =
      reqBody?.schema !== undefined
        ? bodyObjectSchema(reqBody.schema, ctx, `${label}的请求体`, reqBody.required)
        : undefined;
    if (body) {
      Object.assign(state.payloadProperties, body.properties);
      state.required.push(...body.required);
    }
  }
  for (const key of Object.keys(state.payloadProperties)) {
    if (Object.hasOwn(state.pathProperties, key))
      return void warn(
        ctx,
        `工具「${name}」的参数「${key}」同时出现在路径与请求体/查询中，当前模型无法表达，已跳过`,
      );
  }
  const responses = resolveNode(operation.responses, ctx, `${label}的响应`);
  const status = responses ? dialect.pickResponseStatus(responses) : undefined;
  const response =
    responses && status ? resolveNode(responses[status], ctx, `${label}的响应`) : undefined;
  const source = response ? dialect.responseSchemaSource(response) : undefined;
  const convertedOutput =
    source !== undefined ? convertSchema(source, ctx, `${label}的响应`, new Set(), 0) : undefined;
  const rawDesc =
    (typeof operation.summary === 'string' ? operation.summary.trim() : '') ||
    (typeof operation.description === 'string' ? operation.description.trim() : '') ||
    `${upper} ${path}`;
  return {
    name,
    description: rawDesc.length > MAX_DESCRIPTION ? rawDesc.slice(0, MAX_DESCRIPTION) : rawDesc,
    method: upper,
    pathTemplate: path.startsWith('/') ? path : `/${path}`,
    inputSchema: {
      type: 'object',
      properties: { ...state.pathProperties, ...state.payloadProperties },
      required: [...new Set(state.required)],
    },
    outputSchema: convertedOutput && isObjectRoot(convertedOutput) ? convertedOutput : undefined,
    paramsIn: isRead ? 'query' : 'body',
    approvalMode: 'allow',
  };
}

export function parseOpenApiDocument(text: string): ParsedOpenApi {
  const root = parseDoc(text);
  const dialect = readDialect(root);
  if (!isRecord(root.paths)) invalidInput('OpenAPI 文档缺少 paths 对象', 'openapi');
  const ctx: OpenApiCtx = { root, warnings: [] };
  const tools: ImportedHttpTool[] = [];
  const used = new Set<string>();
  for (const [path, rawItem] of Object.entries(root.paths)) {
    const item = resolveNode(rawItem, ctx, `路径「${path}」`);
    if (!item) continue;
    const itemParameters = readParameters(item.parameters, ctx, `路径「${path}」`);
    for (const method of HTTP_METHODS) {
      const op = item[method];
      if (!isRecord(op)) continue;
      const tool = buildTool(path, method, op, itemParameters, ctx, used, dialect);
      if (!tool) continue;
      if (tools.length >= MAX_OPERATIONS)
        fail('PAYLOAD_TOO_LARGE', '接口数量超过上限 200，请拆分后再导入', { path: 'openapi' });
      tools.push(tool);
    }
  }
  return { tools, warnings: ctx.warnings };
}
