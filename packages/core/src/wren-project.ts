import { isMap, parseDocument } from 'yaml';

const MODEL_PATH = /^models\/[^/]+\/metadata\.yml$/;

function normalizeSafePath(path: string): string | null {
  if (path === '' || path.includes('\x00') || path.includes('\\') || path.startsWith('/'))
    return null;
  const parts = path.split('/').filter((part) => part !== '' && part !== '.');
  if (parts.length === 0 || parts.some((part) => part === '..')) return null;
  const name = parts.at(-1);
  return name === '.env' || name === 'profiles.yml' ? null : parts.join('/');
}

function isValidYaml(content: string, requireMap: boolean): boolean {
  const doc = parseDocument(content);
  if (doc.errors.length > 0 || (requireMap && !isMap(doc.contents))) return false;
  try {
    doc.toJS();
    return true;
  } catch {
    return false;
  }
}

export function validateWrenProjectFiles(
  files: Record<string, string>,
): { ok: true } | { ok: false; error: string } {
  const entries: { path: string; normalized: string; content: string }[] = [];
  const normalizedToPath = new Map<string, string>();
  for (const path of Object.keys(files)) {
    const normalized = normalizeSafePath(path);
    if (normalized === null) return { ok: false, error: `文件路径不合法：${path}` };
    const existing = normalizedToPath.get(normalized);
    if (existing !== undefined) return { ok: false, error: `文件路径冲突：${existing} 与 ${path}` };
    normalizedToPath.set(normalized, path);
    entries.push({ path, normalized, content: files[path] ?? '' });
  }

  if (!normalizedToPath.has('wren_project.yml'))
    return { ok: false, error: '缺少必需文件 wren_project.yml' };
  if (![...normalizedToPath.keys()].some((n) => MODEL_PATH.test(n))) {
    return { ok: false, error: '至少需要一个 models/<表>/metadata.yml 模型文件' };
  }

  for (const { path, normalized, content } of entries) {
    if (normalized === 'wren_project.yml' || MODEL_PATH.test(normalized)) {
      if (!isValidYaml(content, true)) return { ok: false, error: `文件 ${path} 不是合法 YAML` };
    } else if (/\.ya?ml$/.test(normalized)) {
      if (!isValidYaml(content, false)) return { ok: false, error: `文件 ${path} 不是合法 YAML` };
    } else if (normalized.endsWith('.json')) {
      try {
        JSON.parse(content);
      } catch {
        return { ok: false, error: `文件 ${path} 不是合法 JSON` };
      }
    }
  }
  return { ok: true };
}
