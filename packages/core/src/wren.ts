import { SECRET_MASK } from '@agentport/shared';
import { isMap, parseDocument } from 'yaml';

import { splitFrontmatter, splitHeading, stripBom } from './plugin-display.js';
import { isRecord } from './record.js';

const MODEL_RE = /^models\/[^/]+\/metadata\.yml$/;
const YAML_MAP_RE =
  /^(?:wren_project|relationships|knowledge\/knowledge|(?:models|views|cubes)\/[^/]+\/metadata)\.yml$/;
const SQL_DOC_RE = /^knowledge\/sql\/.+\.md$/;
const SECRET_SUBS =
  'password,secret,token,credential,connection_url,connectionurl,access_key,private_key,key_id,keyid,ssl_ca,sslca'.split(
    ',',
  );
const SECRET_BOUNDARY_RE = /(?:^|[_-])(?:pat|dsn)(?:$|[_-])/;
const DOC_BUCKET_RE = /^knowledge\/(rules|glossary|metrics|caveats)\/.+\.md$/;

export type WrenSqlExample = Record<'path' | 'nl' | 'sql' | 'description', string>;
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const optStr = (v: unknown) => (typeof v === 'string' ? v : null);
const recs = (v: unknown) => (Array.isArray(v) ? v : []).filter(isRecord);
const propsOf = (o: Record<string, unknown>) => (isRecord(o.properties) ? o.properties : {});
const descOf = (o: Record<string, unknown>) => str(o.description) || str(propsOf(o).description);
const stemOf = (p: string) => (p.split('/').at(-1) ?? p).replace(/\.[^.]+$/, '');
const arr = (a: unknown, b?: unknown) => (Array.isArray(a) ? a : Array.isArray(b) ? b : []);

function parseYamlValue(content: string): { ok: true; value: unknown; isMap: boolean } | { ok: false } {
  const doc = parseDocument(content);
  if (doc.errors.length) return { ok: false };
  try {
    return { ok: true, value: doc.toJS(), isMap: isMap(doc.contents) };
  } catch {
    return { ok: false };
  }
}
export function normalizeWrenProjectPath(path: string): string | null {
  if (!path || path.includes('\x00') || path.includes('\\') || path.startsWith('/') || path.endsWith('/')) return null;
  const parts = path.split('/').filter((p) => p && p !== '.');
  const tail = parts.at(-1);
  return !parts.length || parts.includes('..') || tail === '.env' || tail === 'profiles.yml' ? null : parts.join('/');
}

export function validateWrenProjectFiles(
  files: Record<string, string>,
  opts?: { expectedDatasource?: string },
): { ok: true } | { ok: false; error: string } {
  const err = (error: string) => ({ ok: false as const, error });
  const entries: Array<{ path: string; norm: string; content: string }> = [];
  const seen = new Map<string, string>();
  for (const [path, content] of Object.entries(files)) {
    const norm = normalizeWrenProjectPath(path);
    if (!norm) return err(`文件路径不合法：${path}`);
    const prev = seen.get(norm);
    if (prev !== undefined) return err(`文件路径冲突：${prev} 与 ${path}`);
    seen.set(norm, path);
    entries.push({ path, norm, content });
  }
  if (!seen.has('wren_project.yml')) return err('缺少必需文件 wren_project.yml');
  if (![...seen.keys()].some((n) => MODEL_RE.test(n))) return err('至少需要一个 models/<表>/metadata.yml 模型文件');
  for (const { path, norm, content } of entries) {
    if (YAML_MAP_RE.test(norm)) {
      const p = parseYamlValue(content);
      if (norm === 'relationships.yml') {
        if (!p.ok || !p.isMap || !isRecord(p.value) || !Array.isArray(p.value.relationships))
          return err('relationships.yml 必须是包含 relationships 数组的 YAML 映射');
      } else if (!p.ok || !p.isMap || (norm === 'wren_project.yml' && !isRecord(p.value)))
        return err(`文件 ${path} 不是合法 YAML 映射`);
      else if (norm === 'wren_project.yml' && isRecord(p.value)) {
        if (!str(p.value.name).trim()) return err('wren_project.yml 缺少非空字符串 name');
        const ds = str(p.value.data_source).trim();
        if (!ds) return err('wren_project.yml 缺少非空字符串 data_source');
        if (opts?.expectedDatasource && ds.toLowerCase() !== opts.expectedDatasource.trim().toLowerCase()) {
          return err(
            `wren_project.yml 的 data_source（${str(p.value.data_source)}）与数据域数据源（${opts.expectedDatasource}）不一致`,
          );
        }
      }
    } else if (SQL_DOC_RE.test(norm)) {
      if (!content.trim()) return err(`文件 ${path} 不能为空`);
    } else if (/\.ya?ml$/.test(norm)) {
      if (!parseYamlValue(content).ok) return err(`文件 ${path} 不是合法 YAML`);
    } else if (norm.endsWith('.json')) {
      try {
        JSON.parse(content);
      } catch {
        return err(`文件 ${path} 不是合法 JSON`);
      }
    }
  }
  return { ok: true };
}

function splitLoose(raw: string): { fields: Record<string, unknown>; body: string } {
  const text = stripBom(raw).replace(/\r\n/g, '\n');
  const s = splitFrontmatter(text);
  if (s.kind !== 'ok') return { fields: {}, body: text };
  const p = parseYamlValue(s.frontmatter);
  return p.ok && p.isMap && isRecord(p.value) ? { fields: p.value, body: s.body } : { fields: {}, body: text };
}

export function extractWrenProjectContext(projectFiles: Record<string, string>) {
  type Doc = { path: string; name: string; content: string };
  const docs: Record<'rules' | 'glossary' | 'metrics' | 'caveats', Doc[]> = {
    rules: [],
    glossary: [],
    metrics: [],
    caveats: [],
  };
  const queries: WrenSqlExample[] = [];
  const entries = Object.entries(projectFiles)
    .flatMap(([rawPath, content]) => {
      const norm = normalizeWrenProjectPath(rawPath);
      return norm ? [{ norm, content }] : [];
    })
    .sort((a, b) => (a.norm < b.norm ? -1 : a.norm > b.norm ? 1 : 0));
  for (const { norm, content } of entries) {
    const isSql = SQL_DOC_RE.test(norm);
    const bucket = isSql
      ? null
      : norm === 'instructions.md'
        ? 'rules'
        : (DOC_BUCKET_RE.exec(norm)?.[1] as keyof typeof docs | undefined);
    if (!isSql && !bucket) continue;
    const { fields, body } = splitLoose(content);
    const { body: withoutHeading, displayName } = splitHeading(body);
    if (isSql) {
      const fence = /```sql[ \t]*\n([\s\S]*?)```/i.exec(body) ?? /```[^\n]*\n([\s\S]*?)```/.exec(body);
      const sql = str(fields.sql).trim() || (fence?.[1] ?? '').trim();
      const prose = withoutHeading.replace(/```[\s\S]*?```/g, '').trim();
      const nl =
        str(fields.nl).trim() ||
        str(fields.question).trim() ||
        str(fields.title).trim() ||
        displayName ||
        prose
          .split('\n')
          .map((l) => l.trim())
          .find(Boolean) ||
        stemOf(norm);
      if (sql || nl)
        queries.push({
          path: norm,
          nl,
          sql,
          description: str(fields.description).trim() || (prose !== nl ? prose : ''),
        });
    } else if (bucket && body.trim()) {
      const name = str(fields.title).trim() || str(fields.name).trim() || displayName || stemOf(norm);
      docs[bucket].push({ path: norm, name, content: body.trim() });
    }
  }
  return { ...docs, queries };
}

function findByName<T extends { name: string }>(items: readonly T[], name: string): T | null {
  const target = name.trim();
  if (!target) return null;
  const lower = target.toLowerCase();
  return items.find((x) => x.name === target) ?? items.find((x) => x.name.toLowerCase() === lower) ?? null;
}

export function parseWrenMdl(mdlManifest: string) {
  let raw: unknown;
  try {
    raw = JSON.parse(mdlManifest);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  const models = recs(raw.models).map((m) => ({
    name: str(m.name),
    description: descOf(m),
    columns: recs(m.columns).map((c) => ({
      name: str(c.name),
      type: str(c.type),
      description: descOf(c),
      isCalculated: c.isCalculated === true,
      notNull: c.notNull === true,
      relationship: optStr(c.relationship),
      expression: optStr(c.expression),
      properties: propsOf(c),
    })),
    primaryKey: optStr(m.primaryKey) || null,
    refSql: optStr(m.refSql),
    rowLevelAccessControls: recs(m.rowLevelAccessControls).map((r) => ({
      name: str(r.name),
      condition: str(r.condition),
      requiredProperties: arr(r.requiredProperties)
        .map((p) => (typeof p === 'string' ? p : isRecord(p) ? str(p.name) : ''))
        .filter(Boolean),
    })),
    properties: propsOf(m),
  }));
  const views = recs(raw.views).map((v) => ({
    name: str(v.name),
    statement: str(v.statement),
    description: descOf(v),
    properties: propsOf(v),
  }));
  const relationships = recs(raw.relationships).map((r) => ({
    name: str(r.name),
    models: arr(r.models).filter((x): x is string => typeof x === 'string'),
    joinType: str(r.joinType),
    condition: str(r.condition),
    properties: propsOf(r),
  }));
  const cubes = recs(arr(raw.cubes, raw.metrics)).map((c) => ({
    name: str(c.name),
    baseObject: str(c.baseObject) || str(c.model),
    description: descOf(c),
    dimensions: arr(c.dimensions, c.dimension),
    measures: arr(c.measures, c.measure),
    timeGrains: arr(c.timeGrains, c.timeGrain),
    properties: propsOf(c),
  }));
  return {
    catalog: str(raw.catalog),
    schema: str(raw.schema),
    dataSource: str(raw.dataSource),
    models,
    views,
    relationships,
    cubes,
    listModels: () =>
      models.map(({ name, description, columns, primaryKey }) => ({
        name,
        description,
        columnCount: columns.length,
        primaryKey,
      })),
    describeModel: (name: string) => findByName(models, name),
    listCubes: () =>
      cubes.map(({ name, baseObject, description, dimensions, measures }) => ({
        name,
        baseObject,
        description,
        dimensionCount: dimensions.length,
        measureCount: measures.length,
      })),
    describeCube: (name: string) => findByName(cubes, name),
    requiredSessionProperties: () =>
      [...new Set(models.flatMap((m) => m.rowLevelAccessControls.flatMap((r) => r.requiredProperties)))].sort(),
  };
}
export type ParsedWrenMdl = NonNullable<ReturnType<typeof parseWrenMdl>>;

const isSecretKey = (key: string) => {
  const norm = key
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
  return SECRET_SUBS.some((h) => norm.includes(h)) || SECRET_BOUNDARY_RE.test(norm);
};
export const maskWrenConnection = (conn: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(conn).map(([k, v]) => [k, isSecretKey(k) ? (v ? SECRET_MASK : '') : v]));
export const mergeWrenConnection = (
  existing: Record<string, string>,
  incoming: Record<string, string>,
): Record<string, string> =>
  Object.fromEntries(Object.entries(incoming).map(([k, v]) => [k, v === SECRET_MASK ? (existing[k] ?? '') : v]));
