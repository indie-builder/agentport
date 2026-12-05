import { type ApiToolInput, apiToolInputSchema } from '@agentport/shared';
import { fieldErrors } from './form.js';

export function parsePairs(text: string, kind: 'env' | 'headers'): Record<string, string> {
  const entries: [string, string][] = [];
  const seen = new Map<string, number>();
  for (const [n, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    if (!line) continue;
    const idx = line.indexOf('=');
    if (idx <= 0) throw new Error(`第 ${n + 1} 行需要 KEY=value 格式，且 KEY 不能为空`);
    const key = line.slice(0, idx).trim();
    const canon = kind === 'headers' ? key.toLowerCase() : key;
    const prev = seen.get(canon);
    if (prev !== undefined)
      throw new Error(`第 ${n + 1} 行的 ${key} 与第 ${prev} 行重复，请合并为一行`);
    seen.set(canon, n + 1);
    entries.push([key, line.slice(idx + 1).trim()]);
  }
  return Object.fromEntries(entries);
}

export function validateToolInput(
  form: ApiToolInput,
  schemaText: string,
): { data: ApiToolInput; errors?: never } | { data?: never; errors: Record<string, string> } {
  let schema: unknown;
  try {
    schema = JSON.parse(schemaText);
  } catch {
    return { errors: { inputSchema: '这里不是合法 JSON，请先修正语法再保存' } };
  }
  const parsed = apiToolInputSchema.safeParse({ ...form, inputSchema: schema });
  if (!parsed.success) return { errors: fieldErrors(parsed.error.issues) };
  if (!form.pathTemplate.trim())
    return { errors: { pathTemplate: '路径不能为空，请填写例如 /users/{id}' } };
  const props = parsed.data.inputSchema.properties;
  const keys =
    props && typeof props === 'object' && !Array.isArray(props) ? Object.keys(props) : [];
  const missing = [...form.pathTemplate.matchAll(/\{([^{}/]+)\}/g)]
    .map((m) => m[1] ?? '')
    .filter((name) => name && !keys.includes(name));
  if (missing.length) {
    return {
      errors: {
        pathTemplate: `路径里的 ${missing.map((n) => `{${n}}`).join('、')} 在 inputSchema.properties 中没有同名属性，请补上后再保存`,
      },
    };
  }
  return { data: parsed.data };
}
