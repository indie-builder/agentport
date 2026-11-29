import { slugSchema } from '@agentport/shared';
import { parse as parseYaml } from 'yaml';
import { fail, invalidInput } from './errors.js';
import {
  bodyObjectSchema,
  convertSchema,
  isObjectRoot,
  type OpenApiCtx,
  resolveNode,
} from './openapi-schema.js';
import { isRecord } from './record.js';

interface ImportedHttpTool {
  name: string;
  description: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  pathTemplate: string;
  inputSchema: Record<string, unknown>;
  /** 响应结构的 JSON Schema；MCP outputSchema 要求 object 根，缺失或非 object 时为 undefined。 */
  outputSchema?: Record<string, unknown> | null | undefined;
  paramsIn: 'query' | 'body';
  approvalMode: 'allow' | 'ask' | 'deny';
}

export interface ParsedOpenApi {
  tools: ImportedHttpTool[];
  warnings: string[];
}

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
const MAX_OPERATIONS = 200;
const MAX_DESCRIPTION = 1000;
const MAX_NAME = 64;

interface OpenApiDialect {
  paramSchema: (parameter: Record<string, unknown>) => unknown;
  hasReadBody: (operation: Record<string, unknown>) => boolean;
  readRequestBody: (
    operation: Record<string, unknown>,
    bodyParameter: Record<string, unknown> | undefined,
    ctx: OpenApiCtx,
    label: string,
  ) => { schema: unknown; required: boolean } | undefined;
  pickResponseStatus: (responses: Record<string, unknown>) => string | undefined;
  responseSchemaSource: (response: Record<string, unknown>) => unknown;
}

const OAS3_DIALECT: OpenApiDialect = {
  paramSchema: (p) => p.schema,
  hasReadBody: (op) => op.requestBody !== undefined,
  readRequestBody(operation, _bodyParameter, ctx, label) {
    const resolved = resolveNode(operation.requestBody, ctx, `${label}的请求体`);
    if (!resolved) return undefined;
    const content = resolved.content;
    if (!isRecord(content) || !Object.hasOwn(content, 'application/json')) {
      ctx.warnings.push(`${label}缺少 application/json 请求体，未生成 body 参数`);
      return undefined;
    }
    const media = content['application/json'];
    if (!isRecord(media) || media.schema === undefined) {
      ctx.warnings.push(`${label}的 application/json 请求体缺少 schema，未生成 body 参数`);
      return undefined;
    }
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

function parseDocument(text: string): Record<string, unknown> {
  const body = text.startsWith('﻿') ? text.slice(1) : text;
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

function readDialect(root: Record<string, unknown>): OpenApiDialect {
  if (typeof root.openapi === 'string' && root.openapi.startsWith('3.')) return OAS3_DIALECT;
  if (root.swagger === '2.0') return OAS2_DIALECT;
  invalidInput('仅支持 OpenAPI 3.x 或 Swagger 2.0 文档', 'openapi');
}

const readParameters = (
  value: unknown,
  ctx: OpenApiCtx,
  label: string,
): Record<string, unknown>[] =>
  Array.isArray(value)
    ? value.flatMap((entry) => {
        const resolved = resolveNode(entry, ctx, `${label}的参数`);
        return resolved ? [resolved] : [];
      })
    : [];

function uniqueName(source: string, used: Set<string>, warnings: string[]): string {
  const raw = source
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[-_]+/, '');
  const candidate0 = raw.slice(0, MAX_NAME).replace(/[-_]+$/, '') || 'tool';
  const base = slugSchema.safeParse(candidate0).success ? candidate0 : 'tool';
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

interface ParamBuildState {
  ctx: OpenApiCtx;
  dialect: OpenApiDialect;
  label: string;
  isRead: boolean;
  pathProperties: Record<string, unknown>;
  payloadProperties: Record<string, unknown>;
  required: string[];
  bodyParameter?: Record<string, unknown>;
}

function paramSchemaOf(
  s: ParamBuildState,
  p: Record<string, unknown>,
  name: string,
): Record<string, unknown> {
  const converted = convertSchema(
    s.dialect.paramSchema(p),
    s.ctx,
    `${s.label}.${name}`,
    new Set(),
    0,
  ) ?? {
    type: 'string',
  };
  if (typeof p.description === 'string' && typeof converted.description !== 'string') {
    converted.description = p.description;
  }
  return converted;
}

const ignoreUnmodeled = (s: ParamBuildState, p: Record<string, unknown>, name: string) =>
  s.ctx.warnings.push(`${s.label}的 ${String(p.in)} 参数「${name}」未建模，已忽略`);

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
      s.ctx.warnings.push(`${s.label}的 query 参数「${name}」在 body 模式下无法表达，已忽略`);
    else {
      s.payloadProperties[name] = paramSchemaOf(s, p, name);
      if (p.required === true) s.required.push(name);
    }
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
  const opId = typeof operation.operationId === 'string' ? operation.operationId : '';
  const name = uniqueName(opId || `${method}_${path}`, used, ctx.warnings);
  const label = `工具「${name}」`;
  const merged = new Map<string, Record<string, unknown>>();
  for (const p of [...itemParameters, ...readParameters(operation.parameters, ctx, label)]) {
    if (typeof p.in === 'string' && typeof p.name === 'string') merged.set(`${p.in}:${p.name}`, p);
  }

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
    const location = typeof p.in === 'string' ? p.in : '';
    if (!paramName) continue;
    const handler = Object.hasOwn(PARAM_HANDLERS, location) ? PARAM_HANDLERS[location] : undefined;
    if (handler) handler(state, p, paramName);
    else ctx.warnings.push(`${label}的 ${location} 参数「${paramName}」未支持，已忽略`);
  }

  if (isRead) {
    if (dialect.hasReadBody(operation)) ctx.warnings.push(`${label}的 ${upper} 请求体已忽略`);
    if (state.bodyParameter) ctx.warnings.push(`${label}的 body 参数已忽略`);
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
    if (Object.hasOwn(state.pathProperties, key)) {
      ctx.warnings.push(
        `工具「${name}」的参数「${key}」同时出现在路径与请求体/查询中，当前模型无法表达，已跳过`,
      );
      return undefined;
    }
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
  const root = parseDocument(text);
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
      const operation = item[method];
      if (!isRecord(operation)) continue;
      const tool = buildTool(path, method, operation, itemParameters, ctx, used, dialect);
      if (!tool) continue;
      if (tools.length >= MAX_OPERATIONS)
        fail('PAYLOAD_TOO_LARGE', '接口数量超过上限 200，请拆分后再导入', { path: 'openapi' });
      tools.push(tool);
    }
  }
  return { tools, warnings: ctx.warnings };
}
