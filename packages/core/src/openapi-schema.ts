import { isRecord } from './record.js';

const MAX_DEPTH = 32;
const MAX_ALL_OF_BRANCHES = 256;

export interface OpenApiCtx {
  root: Record<string, unknown>;
  warnings: string[];
}

function resolvePointer(root: unknown, ref: string): unknown {
  let current: unknown = root;
  for (const segment of ref.slice(2).split('/')) {
    const key = segment.replace(/~1/g, '/').replace(/~0/g, '~');
    if (Array.isArray(current)) {
      const index = Number(key);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return undefined;
      current = current[index];
    } else if (isRecord(current) && Object.hasOwn(current, key)) {
      current = current[key];
    } else {
      return undefined;
    }
  }
  return current;
}

function resolveLocalRef(
  ref: string,
  ctx: OpenApiCtx,
  label: string,
  seen: Set<string>,
  cycleDesc: string,
): unknown {
  if (!ref.startsWith('#/')) {
    ctx.warnings.push(`${label}引用了外部 $ref（${ref}），已跳过`);
    return undefined;
  }
  if (seen.has(ref)) {
    ctx.warnings.push(`${label}的 $ref ${cycleDesc}（${ref}），已跳过`);
    return undefined;
  }
  const target = resolvePointer(ctx.root, ref);
  if (target === undefined) ctx.warnings.push(`${label}的 $ref 无法解析（${ref}），已跳过`);
  return target;
}

export function resolveNode(
  node: unknown,
  ctx: OpenApiCtx,
  label: string,
): Record<string, unknown> | undefined {
  let current = node;
  const seen = new Set<string>();
  for (let depth = 0; isRecord(current); depth += 1) {
    const ref = current.$ref;
    if (typeof ref !== 'string') return current;
    if (depth >= MAX_DEPTH) {
      ctx.warnings.push(`${label}的 $ref 存在循环或层级过深（${ref}），已跳过`);
      return undefined;
    }
    const target = resolveLocalRef(ref, ctx, label, seen, '存在循环或层级过深');
    if (target === undefined) return undefined;
    seen.add(ref);
    current = target;
  }
  return undefined;
}

export function convertSchema(
  node: unknown,
  ctx: OpenApiCtx,
  label: string,
  refStack: Set<string>,
  depth: number,
): Record<string, unknown> | undefined {
  if (depth > MAX_DEPTH) {
    ctx.warnings.push(`${label}的 schema 嵌套过深，已省略`);
    return undefined;
  }
  if (!isRecord(node)) return undefined;
  if (typeof node.$ref === 'string') {
    const ref = node.$ref;
    const target = resolveLocalRef(ref, ctx, label, refStack, '存在循环');
    if (target === undefined) return undefined;
    refStack.add(ref);
    const converted = convertSchema(target, ctx, label, refStack, depth + 1);
    refStack.delete(ref);
    return converted;
  }

  const out: Record<string, unknown> = {};
  const convertList = (items: unknown[], suffix: string) =>
    items.flatMap((item) => {
      const entry = convertSchema(item, ctx, `${label}${suffix}`, refStack, depth + 1);
      return entry ? [entry] : [];
    });

  if (
    typeof node.type === 'string' ||
    (Array.isArray(node.type) && node.type.every((i) => typeof i === 'string'))
  ) {
    out.type = node.type;
  }
  for (const key of ['format', 'description'] as const)
    if (typeof node[key] === 'string') out[key] = node[key];
  if (Array.isArray(node.enum)) out.enum = node.enum;
  if (Object.hasOwn(node, 'default')) out.default = node.default;
  if (typeof node.nullable === 'boolean') out.nullable = node.nullable;
  if (Array.isArray(node.required)) {
    const required = node.required.filter((item): item is string => typeof item === 'string');
    if (required.length > 0) out.required = required;
  }
  if (isRecord(node.properties)) {
    const properties: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node.properties)) {
      const entry = convertSchema(value, ctx, `${label}.${key}`, refStack, depth + 1);
      if (entry) properties[key] = entry;
    }
    out.properties = properties;
  }
  if (isRecord(node.items)) {
    const entry = convertSchema(node.items, ctx, `${label}[]`, refStack, depth + 1);
    if (entry) out.items = entry;
  } else if (Array.isArray(node.items)) {
    out.items = convertList(node.items, '[]');
  }
  for (const keyword of ['allOf', 'anyOf', 'oneOf'] as const) {
    if (Array.isArray(node[keyword])) out[keyword] = convertList(node[keyword], `.${keyword}`);
  }
  if (isRecord(node.not)) {
    const entry = convertSchema(node.not, ctx, `${label}.not`, refStack, depth + 1);
    if (entry) out.not = entry;
  }
  if (typeof node.additionalProperties === 'boolean')
    out.additionalProperties = node.additionalProperties;
  else if (isRecord(node.additionalProperties)) {
    const entry = convertSchema(
      node.additionalProperties,
      ctx,
      `${label}.additionalProperties`,
      refStack,
      depth + 1,
    );
    if (entry) out.additionalProperties = entry;
  }
  return out;
}

export function bodyObjectSchema(
  node: unknown,
  ctx: OpenApiCtx,
  label: string,
  bodyRequired: boolean,
): { properties: Record<string, unknown>; required: string[] } | undefined {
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
      ctx.warnings.push(`${label}存在循环或层级过深的 allOf，已跳过其余分支`);
      break;
    }
    expanded += 1;
    const resolved = resolveNode(entry.node, ctx, label);
    if (!resolved) continue;
    if (resolved.anyOf !== undefined || resolved.oneOf !== undefined) {
      ctx.warnings.push(`${label}包含 anyOf/oneOf 组合，无法可靠展开，未生成 body 参数`);
      return undefined;
    }
    if (sources.includes(resolved)) continue;
    sources.push(resolved);
    if (Array.isArray(resolved.allOf)) {
      const path = ref === undefined ? entry.refs : new Set(entry.refs).add(ref);
      for (const branch of resolved.allOf)
        pending.push({ node: branch, depth: entry.depth + 1, refs: path });
    }
  }
  if (!sources.some((s) => isRecord(s.properties)) && schema.type !== 'object') {
    ctx.warnings.push(`${label}不是 object，未生成 body 参数`);
    return undefined;
  }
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
          ctx.warnings.push(
            `请求体属性「${key}」在多个 allOf 分支中重复，已合并（后者覆盖同名键）`,
          );
        } else {
          properties[key] = entry;
        }
      }
    }
    if (Array.isArray(source.required)) {
      for (const item of source.required) if (typeof item === 'string') required.push(item);
    }
  }
  return { properties, required: bodyRequired ? required : [] };
}

export function isObjectRoot(schema: Record<string, unknown>): boolean {
  if (schema.type === 'object' || isRecord(schema.properties)) return true;
  for (const keyword of ['allOf', 'anyOf', 'oneOf'] as const) {
    const branches = schema[keyword];
    if (Array.isArray(branches))
      return branches.length > 0 && branches.every((b) => isRecord(b) && isObjectRoot(b));
  }
  return false;
}
