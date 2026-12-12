import { slugSchema } from '@agentport/shared';
import { parse as parseYaml } from 'yaml';

import { fail, invalidInput } from './errors.js';
import { stripBom } from './plugin-display.js';
import { isRecord } from './record.js';

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
const [MAX_DEPTH, MAX_NAME] = [32, 64];
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const isStr = (v: unknown): v is string => typeof v === 'string';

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
const isObjectRoot = (s: Record<string, unknown>): boolean =>
  s.type === 'object' ||
  isRecord(s.properties) ||
  (['allOf', 'anyOf', 'oneOf'] as const).some(
    (kw) => Array.isArray(s[kw]) && s[kw].length > 0 && s[kw].every((x) => isRecord(x) && isObjectRoot(x)),
  );

export function parseOpenApiDocument(text: string) {
  function bad(m: string): never {
    return invalidInput(m, 'openapi');
  }
  const body = stripBom(text);
  let root: unknown;
  try {
    root = JSON.parse(body);
  } catch {
    try {
      root = parseYaml(body);
    } catch {
      bad('无法解析 OpenAPI 文档：不是合法的 JSON 或 YAML');
    }
  }
  if (!isRecord(root)) bad('OpenAPI 文档顶层必须是对象');
  if (!isStr(root.openapi) || !root.openapi.startsWith('3.')) bad('仅支持 OpenAPI 3.x 文档');
  if (!isRecord(root.paths)) bad('OpenAPI 文档缺少 paths 对象');

  const warnings: string[] = [];
  const tools: Array<
    Record<'name' | 'description' | 'pathTemplate', string> & {
      method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
      inputSchema: Record<string, unknown>;
      outputSchema?: Record<string, unknown> | null | undefined;
      paramsIn: 'query' | 'body';
      approvalMode: 'allow' | 'ask' | 'deny';
    }
  > = [];
  const used = new Set<string>();
  const warn = (msg: string): undefined => {
    warnings.push(msg);
    return undefined;
  };
  const deref = (ref: string, label: string, seen: Set<string>, deep: boolean, cycleMsg: string) => {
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
      if (!isStr(cur.$ref)) return cur;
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
    if (isStr(node.$ref)) {
      const target = deref(node.$ref, label, refs, false, '存在循环');
      if (target === undefined) return undefined;
      refs.add(node.$ref);
      const out = convertSchema(target, label, refs, depth + 1);
      refs.delete(node.$ref);
      return out;
    }
    const conv = (v: unknown, sub: string) => convertSchema(v, sub, refs, depth + 1);
    const convList = (arr: unknown[], sub: string) => arr.map((i) => conv(i, sub)).filter(isRecord);
    const out: Record<string, unknown> = {};
    const setConv = (k: string, v: unknown, sub: string) => {
      const c = isRecord(v) ? conv(v, sub) : undefined;
      if (c) out[k] = c;
    };
    if (isStr(node.type) || (Array.isArray(node.type) && node.type.every(isStr))) out.type = node.type;
    for (const k of ['format', 'description'] as const) if (isStr(node[k])) out[k] = node[k];
    if (Array.isArray(node.enum)) out.enum = node.enum;
    if (Object.hasOwn(node, 'default')) out.default = node.default;
    if (typeof node.nullable === 'boolean') out.nullable = node.nullable;
    const req = Array.isArray(node.required) ? node.required.filter(isStr) : [];
    if (req.length) out.required = req;
    if (isRecord(node.properties))
      out.properties = Object.fromEntries(
        Object.entries(node.properties).flatMap(([k, v]) => {
          const c = conv(v, `${label}.${k}`);
          return c ? [[k, c]] : [];
        }),
      );
    if (Array.isArray(node.items)) out.items = convList(node.items, `${label}[]`);
    else setConv('items', node.items, `${label}[]`);
    for (const kw of ['allOf', 'anyOf', 'oneOf'] as const)
      if (Array.isArray(node[kw])) out[kw] = convList(node[kw], `${label}.${kw}`);
    setConv('not', node.not, `${label}.not`);
    if (typeof node.additionalProperties === 'boolean') out.additionalProperties = node.additionalProperties;
    else setConv('additionalProperties', node.additionalProperties, `${label}.additionalProperties`);
    return out;
  };
  const paramSchema = (p: Record<string, unknown>, label: string) => {
    const out = convertSchema(p.schema, label) ?? { type: 'string' };
    if (isStr(p.description) && !isStr(out.description)) out.description = p.description;
    return out;
  };
  const bodyObject = (node: unknown, label: string, bodyReq: boolean) => {
    const schema = resolveNode(node, label);
    if (!schema) return undefined;
    const rootRef = isRecord(node) && isStr(node.$ref) ? node.$ref : undefined;
    const sources: Record<string, unknown>[] = [];
    const queue = [{ node: schema as unknown, depth: 0, refs: new Set(rootRef ? [rootRef] : []) }];
    for (let expanded = 0; queue.length;) {
      const cur = queue.shift();
      if (!cur) break;
      const ref = isRecord(cur.node) && isStr(cur.node.$ref) ? cur.node.$ref : undefined;
      if (cur.depth > MAX_DEPTH || (ref && cur.refs.has(ref)) || expanded++ >= 256) {
        warn(`${label}存在循环或层级过深的 allOf，已跳过其余分支`);
        break;
      }
      const res = resolveNode(cur.node, label);
      if (!res) continue;
      if (res.anyOf !== undefined || res.oneOf !== undefined)
        return warn(`${label}包含 anyOf/oneOf 组合，无法可靠展开，未生成 body 参数`);
      if (sources.includes(res)) continue;
      sources.push(res);
      if (Array.isArray(res.allOf)) {
        const next = ref ? new Set(cur.refs).add(ref) : cur.refs;
        for (const b of res.allOf) queue.push({ node: b, depth: cur.depth + 1, refs: next });
      }
    }
    if (!sources.some((s) => isRecord(s.properties)) && schema.type !== 'object')
      return warn(`${label}不是 object，未生成 body 参数`);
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
      if (Array.isArray(s.required)) required.push(...s.required.filter(isStr));
    }
    return { properties, required: bodyReq ? required : [] };
  };
  const responseSchema = (op: Record<string, unknown>, label: string) => {
    const resMap = resolveNode(op.responses, `${label}的响应`);
    if (!resMap) return undefined;
    const status =
      ['200', '201'].find((k) => Object.hasOwn(resMap, k)) ??
      Object.keys(resMap).find((k) => /^2\d\d$/.test(k)) ??
      (Object.hasOwn(resMap, 'default') ? 'default' : undefined);
    const res = status ? resolveNode(resMap[status], `${label}的响应`) : undefined;
    const media = res && isRecord(res.content) ? res.content['application/json'] : undefined;
    const converted =
      isRecord(media) && media.schema !== undefined ? convertSchema(media.schema, `${label}的响应`) : undefined;
    return converted && isObjectRoot(converted) ? converted : undefined;
  };
  const readParams = (v: unknown, label: string) =>
    Array.isArray(v) ? v.map((e) => resolveNode(e, `${label}的参数`)).filter(isRecord) : [];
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
    for (let i = 1; ; i++) {
      const next = i === 1 ? base : `${base.slice(0, MAX_NAME - String(i).length - 1).replace(/[-_]+$/, '')}-${i}`;
      if (used.has(next)) continue;
      used.add(next);
      if (i > 1) warn(`工具名「${base}」重复，已改为「${next}」`);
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
      const upper = method.toUpperCase() as (typeof tools)[number]['method'];
      const name = uniqueName(isStr(op.operationId) && op.operationId ? op.operationId : `${method}_${path}`);
      const label = `工具「${name}」`;
      const merged = new Map<string, Record<string, unknown>>();
      for (const p of [...itemParams, ...readParams(op.parameters, label)])
        if (isStr(p.in) && isStr(p.name)) merged.set(`${p.in}:${p.name}`, p);
      const [pathProps, payloadProps]: [Record<string, unknown>, Record<string, unknown>] = [{}, {}];
      const required: string[] = [];
      const isRead = method === 'get' || method === 'delete';
      for (const p of merged.values()) {
        const [pn, pIn] = [isStr(p.name) ? p.name : '', isStr(p.in) ? p.in : ''];
        if (!pn || !pIn) continue;
        if (pIn === 'path' || (pIn === 'query' && isRead)) {
          (pIn === 'path' ? pathProps : payloadProps)[pn] = paramSchema(p, `${label}.${pn}`);
          if (pIn === 'path' || p.required === true) required.push(pn);
        } else if (pIn === 'query') warn(`${label}的 query 参数「${pn}」在 body 模式下无法表达，已忽略`);
        else
          warn(`${label}的 ${pIn} 参数「${pn}」${pIn === 'header' || pIn === 'cookie' ? '未建模' : '未支持'}，已忽略`);
      }
      if (isRead) {
        if (op.requestBody !== undefined) warn(`${label}的 ${upper} 请求体已忽略`);
      } else {
        const rb = resolveNode(op.requestBody, `${label}的请求体`);
        if (rb) {
          const hasJson = isRecord(rb.content) && Object.hasOwn(rb.content, 'application/json');
          const media = hasJson ? (rb.content as Record<string, unknown>)['application/json'] : undefined;
          if (!hasJson) warn(`${label}缺少 application/json 请求体，未生成 body 参数`);
          else if (!isRecord(media) || media.schema === undefined)
            warn(`${label}的 application/json 请求体缺少 schema，未生成 body 参数`);
          else {
            const b = bodyObject(media.schema, `${label}的请求体`, rb.required === true);
            if (b) {
              Object.assign(payloadProps, b.properties);
              required.push(...b.required);
            }
          }
        }
      }
      const dup = Object.keys(payloadProps).find((k) => Object.hasOwn(pathProps, k));
      if (dup) {
        warn(`工具「${name}」的参数「${dup}」同时出现在路径与请求体/查询中，当前模型无法表达，已跳过`);
        continue;
      }
      if (tools.length >= 200) fail('PAYLOAD_TOO_LARGE', '接口数量超过上限 200，请拆分后再导入', { path: 'openapi' });
      const desc = str(op.summary) || str(op.description) || `${upper} ${path}`;
      const inputSchema = {
        type: 'object',
        properties: { ...pathProps, ...payloadProps },
        required: [...new Set(required)],
      };
      tools.push({
        name,
        description: desc.slice(0, 1000),
        method: upper,
        pathTemplate: path.startsWith('/') ? path : `/${path}`,
        inputSchema,
        outputSchema: responseSchema(op, label),
        paramsIn: isRead ? 'query' : 'body',
        approvalMode: 'allow',
      });
    }
  }
  return { tools, warnings };
}
