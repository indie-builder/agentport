import { slugSchema } from '@agentport/shared';
import { parse as parseYaml } from 'yaml';
import { fail, invalidInput } from './errors.js';
import { isRecord } from './record.js';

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

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
const MAX_DEPTH = 32;
const MAX_NAME = 64;
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

function resolvePointer(root: unknown, ref: string): unknown {
  let cur: unknown = root;
  for (const seg of ref.slice(2).split('/')) {
    const key = seg.replace(/~1/g, '/').replace(/~0/g, '~');
    if (Array.isArray(cur)) {
      const i = Number(key);
      if (!Number.isInteger(i) || i < 0 || i >= cur.length) return undefined;
      cur = cur[i];
    } else if (isRecord(cur) && Object.hasOwn(cur, key)) cur = cur[key];
    else return undefined;
  }
  return cur;
}

function isObjectRoot(s: Record<string, unknown>): boolean {
  if (s.type === 'object' || isRecord(s.properties)) return true;
  for (const kw of ['allOf', 'anyOf', 'oneOf'] as const) {
    const b = s[kw];
    if (Array.isArray(b)) return b.length > 0 && b.every((x) => isRecord(x) && isObjectRoot(x));
  }
  return false;
}

export function parseOpenApiDocument(text: string): ParsedOpenApi {
  const body = text.startsWith('\uFEFF') ? text.slice(1) : text;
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
  const openapi3 = typeof root.openapi === 'string' && root.openapi.startsWith('3.');
  if (!openapi3 && root.swagger !== '2.0') {
    invalidInput('仅支持 OpenAPI 3.x 或 Swagger 2.0 文档', 'openapi');
  }
  if (!isRecord(root.paths)) invalidInput('OpenAPI 文档缺少 paths 对象', 'openapi');

  const warnings: string[] = [];
  const tools: ImportedHttpTool[] = [];
  const used = new Set<string>();
  const warn = (msg: string): undefined => {
    warnings.push(msg);
    return undefined;
  };

  const deref = (
    ref: string,
    label: string,
    seen: Set<string>,
    deep: boolean,
    cycleMsg: string,
  ) => {
    if (!ref.startsWith('#/')) return warn(`${label}引用了外部 $ref（${ref}），已跳过`);
    if (seen.has(ref) || deep) return warn(`${label}的 $ref ${cycleMsg}（${ref}），已跳过`);
    const target = resolvePointer(root, ref);
    return target === undefined ? warn(`${label}的 $ref 无法解析（${ref}），已跳过`) : target;
  };

  const resolveNode = (node: unknown, label: string): Record<string, unknown> | undefined => {
    let cur = node;
    const seen = new Set<string>();
    for (let depth = 0; ; depth++) {
      if (!isRecord(cur)) return undefined;
      if (typeof cur.$ref !== 'string') return cur;
      const target = deref(cur.$ref, label, seen, depth >= MAX_DEPTH, '存在循环或层级过深');
      if (target === undefined) return undefined;
      seen.add(cur.$ref);
      cur = target;
    }
  };

  const convertSchema = (
    node: unknown,
    label: string,
    refs = new Set<string>(),
    depth = 0,
  ): Record<string, unknown> | undefined => {
    if (depth > MAX_DEPTH) return warn(`${label}的 schema 嵌套过深，已省略`);
    if (!isRecord(node)) return undefined;
    if (typeof node.$ref === 'string') {
      const ref = node.$ref;
      const target = deref(ref, label, refs, false, '存在循环');
      if (target === undefined) return undefined;
      refs.add(ref);
      const out = convertSchema(target, label, refs, depth + 1);
      refs.delete(ref);
      return out;
    }
    const out: Record<string, unknown> = {};
    if (
      typeof node.type === 'string' ||
      (Array.isArray(node.type) && node.type.every((i) => typeof i === 'string'))
    ) {
      out.type = node.type;
    }
    if (typeof node.format === 'string') out.format = node.format;
    if (typeof node.description === 'string') out.description = node.description;
    if (Array.isArray(node.enum)) out.enum = node.enum;
    if (Object.hasOwn(node, 'default')) out.default = node.default;
    if (typeof node.nullable === 'boolean') out.nullable = node.nullable;
    if (Array.isArray(node.required)) {
      const req = node.required.filter((i): i is string => typeof i === 'string');
      if (req.length) out.required = req;
    }
    if (isRecord(node.properties)) {
      const props: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node.properties)) {
        const c = convertSchema(v, `${label}.${k}`, refs, depth + 1);
        if (c) props[k] = c;
      }
      out.properties = props;
    }
    const convList = (arr: unknown[], sub: string) =>
      arr.flatMap((i) => {
        const c = convertSchema(i, sub, refs, depth + 1);
        return c ? [c] : [];
      });
    if (isRecord(node.items)) {
      const c = convertSchema(node.items, `${label}[]`, refs, depth + 1);
      if (c) out.items = c;
    } else if (Array.isArray(node.items)) out.items = convList(node.items, `${label}[]`);
    for (const kw of ['allOf', 'anyOf', 'oneOf'] as const) {
      if (Array.isArray(node[kw])) out[kw] = convList(node[kw], `${label}.${kw}`);
    }
    if (isRecord(node.not)) {
      const c = convertSchema(node.not, `${label}.not`, refs, depth + 1);
      if (c) out.not = c;
    }
    if (typeof node.additionalProperties === 'boolean')
      out.additionalProperties = node.additionalProperties;
    else if (isRecord(node.additionalProperties)) {
      const c = convertSchema(
        node.additionalProperties,
        `${label}.additionalProperties`,
        refs,
        depth + 1,
      );
      if (c) out.additionalProperties = c;
    }
    return out;
  };

  const paramSchema = (p: Record<string, unknown>, label: string) => {
    const out = convertSchema(openapi3 ? p.schema : p, label) ?? { type: 'string' };
    if (typeof p.description === 'string' && typeof out.description !== 'string') {
      out.description = p.description;
    }
    return out;
  };

  const bodyObject = (node: unknown, label: string, bodyReq: boolean) => {
    const schema = resolveNode(node, label);
    if (!schema) return undefined;
    const rootRef = isRecord(node) && typeof node.$ref === 'string' ? node.$ref : undefined;
    const sources: Record<string, unknown>[] = [];
    const queue = [
      { node: schema as unknown, depth: 0, refs: rootRef ? new Set([rootRef]) : new Set<string>() },
    ];
    for (let expanded = 0; queue.length > 0; ) {
      const cur = queue.shift();
      if (!cur) break;
      const ref =
        isRecord(cur.node) && typeof cur.node.$ref === 'string' ? cur.node.$ref : undefined;
      if (cur.depth > MAX_DEPTH || (ref && cur.refs.has(ref)) || expanded >= 256) {
        warn(`${label}存在循环或层级过深的 allOf，已跳过其余分支`);
        break;
      }
      expanded++;
      const res = resolveNode(cur.node, label);
      if (!res) continue;
      if (res.anyOf !== undefined || res.oneOf !== undefined) {
        return warn(`${label}包含 anyOf/oneOf 组合，无法可靠展开，未生成 body 参数`);
      }
      if (sources.includes(res)) continue;
      sources.push(res);
      if (Array.isArray(res.allOf)) {
        const next = ref ? new Set(cur.refs).add(ref) : cur.refs;
        for (const b of res.allOf) queue.push({ node: b, depth: cur.depth + 1, refs: next });
      }
    }
    if (!sources.some((s) => isRecord(s.properties)) && schema.type !== 'object') {
      return warn(`${label}不是 object，未生成 body 参数`);
    }
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    for (const s of sources) {
      if (isRecord(s.properties)) {
        for (const [k, v] of Object.entries(s.properties)) {
          const entry = convertSchema(v, `${label}.${k}`);
          if (!entry) continue;
          const prev = properties[k];
          if (isRecord(prev)) {
            properties[k] = { ...prev, ...entry };
            warn(`请求体属性「${k}」在多个 allOf 分支中重复，已合并（后者覆盖同名键）`);
          } else properties[k] = entry;
        }
      }
      if (Array.isArray(s.required)) {
        for (const i of s.required) if (typeof i === 'string') required.push(i);
      }
    }
    return { properties, required: bodyReq ? required : [] };
  };

  const responseSchema = (op: Record<string, unknown>, label: string) => {
    const resMap = resolveNode(op.responses, `${label}的响应`);
    if (!resMap) return undefined;
    const status = openapi3
      ? (['200', '201'].find((k) => Object.hasOwn(resMap, k)) ??
        Object.keys(resMap).find((k) => /^2\d\d$/.test(k)) ??
        (Object.hasOwn(resMap, 'default') ? 'default' : undefined))
      : Object.hasOwn(resMap, '200')
        ? '200'
        : undefined;
    const res = status ? resolveNode(resMap[status], `${label}的响应`) : undefined;
    const media =
      openapi3 && res && isRecord(res.content) ? res.content['application/json'] : undefined;
    const src = !res
      ? undefined
      : openapi3
        ? isRecord(media)
          ? media.schema
          : undefined
        : res.schema;
    if (src === undefined) return undefined;
    const converted = convertSchema(src, `${label}的响应`);
    return converted && isObjectRoot(converted) ? converted : undefined;
  };

  const readParams = (v: unknown, label: string) =>
    Array.isArray(v)
      ? v.flatMap((e) => {
          const r = resolveNode(e, `${label}的参数`);
          return r ? [r] : [];
        })
      : [];

  const uniqueName = (source: string) => {
    const cand =
      source
        .toLowerCase()
        .replace(/[^a-z0-9-_]+/g, '_')
        .replace(/_+/g, '_')
        .replace(/^[-_]+/, '')
        .slice(0, MAX_NAME)
        .replace(/[-_]+$/, '') || 'tool';
    const base = slugSchema.safeParse(cand).success ? cand : 'tool';
    if (!used.has(base)) {
      used.add(base);
      return base;
    }
    for (let i = 2; ; i++) {
      const sfx = `-${i}`;
      const next = `${base.slice(0, MAX_NAME - sfx.length).replace(/[-_]+$/, '')}${sfx}`;
      if (used.has(next)) continue;
      used.add(next);
      warn(`工具名「${base}」重复，已改为「${next}」`);
      return next;
    }
  };

  for (const [path, rawItem] of Object.entries(root.paths)) {
    const item = resolveNode(rawItem, `路径「${path}」`);
    if (!item) continue;
    const itemParams = readParams(item.parameters, `路径「${path}」`);
    for (const method of HTTP_METHODS) {
      const op = item[method];
      if (!isRecord(op)) continue;
      const upper = method.toUpperCase() as ImportedHttpTool['method'];
      const name = uniqueName(
        typeof op.operationId === 'string' && op.operationId ? op.operationId : `${method}_${path}`,
      );
      const label = `工具「${name}」`;
      const merged = new Map<string, Record<string, unknown>>();
      for (const p of [...itemParams, ...readParams(op.parameters, label)]) {
        if (typeof p.in === 'string' && typeof p.name === 'string')
          merged.set(`${p.in}:${p.name}`, p);
      }
      const pathProps: Record<string, unknown> = {};
      const payloadProps: Record<string, unknown> = {};
      const required: string[] = [];
      let bodyParam: Record<string, unknown> | undefined;
      const isRead = method === 'get' || method === 'delete';

      for (const p of merged.values()) {
        const pn = typeof p.name === 'string' ? p.name : '';
        if (!pn) continue;
        if (p.in === 'path') {
          pathProps[pn] = paramSchema(p, `${label}.${pn}`);
          required.push(pn);
        } else if (p.in === 'query') {
          if (isRead) {
            payloadProps[pn] = paramSchema(p, `${label}.${pn}`);
            if (p.required === true) required.push(pn);
          } else warn(`${label}的 query 参数「${pn}」在 body 模式下无法表达，已忽略`);
        } else if (p.in === 'header' || p.in === 'cookie')
          warn(`${label}的 ${p.in} 参数「${pn}」未建模，已忽略`);
        else if (p.in === 'body') bodyParam = p;
        else warn(`${label}的 ${p.in} 参数「${pn}」未支持，已忽略`);
      }

      if (isRead) {
        if (openapi3 && op.requestBody !== undefined) warn(`${label}的 ${upper} 请求体已忽略`);
        if (bodyParam) warn(`${label}的 body 参数已忽略`);
      } else {
        let schema: unknown;
        let bodyReq = false;
        if (openapi3) {
          const rb = resolveNode(op.requestBody, `${label}的请求体`);
          if (rb) {
            if (!isRecord(rb.content) || !Object.hasOwn(rb.content, 'application/json')) {
              warn(`${label}缺少 application/json 请求体，未生成 body 参数`);
            } else {
              const m = rb.content['application/json'];
              if (!isRecord(m) || m.schema === undefined) {
                warn(`${label}的 application/json 请求体缺少 schema，未生成 body 参数`);
              } else {
                schema = m.schema;
                bodyReq = rb.required === true;
              }
            }
          }
        } else {
          schema = bodyParam?.schema;
          bodyReq = bodyParam?.required === true;
        }
        if (schema !== undefined) {
          const b = bodyObject(schema, `${label}的请求体`, bodyReq);
          if (b) {
            Object.assign(payloadProps, b.properties);
            required.push(...b.required);
          }
        }
      }

      const dup = Object.keys(payloadProps).find((k) => Object.hasOwn(pathProps, k));
      if (dup) {
        warn(
          `工具「${name}」的参数「${dup}」同时出现在路径与请求体/查询中，当前模型无法表达，已跳过`,
        );
        continue;
      }
      if (tools.length >= 200) {
        fail('PAYLOAD_TOO_LARGE', '接口数量超过上限 200，请拆分后再导入', { path: 'openapi' });
      }
      const desc = str(op.summary) || str(op.description) || `${upper} ${path}`;
      tools.push({
        name,
        description: desc.length > 1000 ? desc.slice(0, 1000) : desc,
        method: upper,
        pathTemplate: path.startsWith('/') ? path : `/${path}`,
        inputSchema: {
          type: 'object',
          properties: { ...pathProps, ...payloadProps },
          required: [...new Set(required)],
        },
        outputSchema: responseSchema(op, label),
        paramsIn: isRead ? 'query' : 'body',
        approvalMode: 'allow',
      });
    }
  }
  return { tools, warnings };
}
