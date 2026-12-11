import { SECRET_MASK } from '@agentport/shared';
import { isMap, parseDocument } from 'yaml';

import { splitHeading, stripBom } from './plugin-display.js';
import { isRecord } from './record.js';

const WREN_MODEL_PATH = /^models\/[^/]+\/metadata\.yml$/;
const WREN_VIEW_PATH = /^views\/[^/]+\/metadata\.yml$/;
const WREN_CUBE_PATH = /^cubes\/[^/]+\/metadata\.yml$/;
const WREN_SQL_DOC_PATH = /^knowledge\/sql\/.+\.md$/;
const WREN_RULE_DOC_PATH = /^knowledge\/rules\/.+\.md$/;
const WREN_GLOSSARY_DOC_PATH = /^knowledge\/glossary\/.+\.md$/;
const WREN_METRICS_DOC_PATH = /^knowledge\/metrics\/.+\.md$/;
const WREN_CAVEATS_DOC_PATH = /^knowledge\/caveats\/.+\.md$/;

const SUBSTRING_SECRET_KEYS = [
  'password',
  'secret',
  'token',
  'credential',
  'connection_url',
  'connectionurl',
  'access_key',
  'private_key',
  'key_id',
  'keyid',
  'ssl_ca',
  'sslca',
];
const BOUNDARY_SECRET_RE = /(?:^|[_-])(?:pat|dsn)(?:$|[_-])/;

export interface WrenContextDocument {
  path: string;
  name: string;
  content: string;
}

export interface WrenSqlExample {
  path: string;
  nl: string;
  sql: string;
  description: string;
}

export interface WrenProjectContext {
  rules: WrenContextDocument[];
  queries: WrenSqlExample[];
  glossary: WrenContextDocument[];
  metrics: WrenContextDocument[];
  caveats: WrenContextDocument[];
}

export interface WrenMdlColumn {
  name: string;
  type: string;
  description: string;
  isCalculated: boolean;
  notNull: boolean;
  relationship: string | null;
  expression: string | null;
  properties: Record<string, unknown>;
}

export interface WrenMdlRowLevelAccessControl {
  name: string;
  requiredProperties: string[];
  condition: string;
}

export interface WrenMdlModel {
  name: string;
  description: string;
  columns: WrenMdlColumn[];
  primaryKey: string | null;
  refSql: string | null;
  rowLevelAccessControls: WrenMdlRowLevelAccessControl[];
  properties: Record<string, unknown>;
}

export interface WrenMdlView {
  name: string;
  statement: string;
  description: string;
  properties: Record<string, unknown>;
}

export interface WrenMdlRelationship {
  name: string;
  models: string[];
  joinType: string;
  condition: string;
  properties: Record<string, unknown>;
}

export interface WrenMdlCube {
  name: string;
  baseObject: string;
  description: string;
  dimensions: unknown[];
  measures: unknown[];
  timeGrains: unknown[];
  properties: Record<string, unknown>;
}

export interface WrenMdlModelSummary {
  name: string;
  description: string;
  columnCount: number;
  primaryKey: string | null;
}

export interface WrenMdlCubeSummary {
  name: string;
  baseObject: string;
  description: string;
  dimensionCount: number;
  measureCount: number;
}

export interface ParsedWrenMdl {
  catalog: string;
  schema: string;
  dataSource: string;
  models: WrenMdlModel[];
  views: WrenMdlView[];
  relationships: WrenMdlRelationship[];
  cubes: WrenMdlCube[];
  listModels: () => WrenMdlModelSummary[];
  describeModel: (name: string) => WrenMdlModel | null;
  listCubes: () => WrenMdlCubeSummary[];
  describeCube: (name: string) => WrenMdlCube | null;
  requiredSessionProperties: () => string[];
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const nonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const readDescription = (obj: Record<string, unknown>): string =>
  str(obj.description) || (isRecord(obj.properties) ? str(obj.properties.description) : '');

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
  if (!path || path.includes('\x00') || path.includes('\\') || path.startsWith('/') || path.endsWith('/')) {
    return null;
  }
  const parts = path.split('/').filter((p) => p && p !== '.');
  const tail = parts.at(-1);
  if (!parts.length || parts.includes('..') || tail === '.env' || tail === 'profiles.yml') {
    return null;
  }
  return parts.join('/');
}

export function validateWrenProjectFiles(
  files: Record<string, string>,
  opts?: { expectedDatasource?: string },
): { ok: true } | { ok: false; error: string } {
  const entries: Array<{ path: string; norm: string; content: string }> = [];
  const seen = new Map<string, string>();
  for (const [path, content] of Object.entries(files)) {
    const norm = normalizeWrenProjectPath(path);
    if (!norm) return { ok: false, error: `文件路径不合法：${path}` };
    const prev = seen.get(norm);
    if (prev !== undefined) return { ok: false, error: `文件路径冲突：${prev} 与 ${path}` };
    seen.set(norm, path);
    entries.push({ path, norm, content });
  }
  if (!seen.has('wren_project.yml')) return { ok: false, error: '缺少必需文件 wren_project.yml' };
  if (![...seen.keys()].some((n) => WREN_MODEL_PATH.test(n))) {
    return { ok: false, error: '至少需要一个 models/<表>/metadata.yml 模型文件' };
  }

  for (const { path, norm, content } of entries) {
    if (norm === 'wren_project.yml') {
      const parsed = parseYamlValue(content);
      if (!parsed.ok || !parsed.isMap || !isRecord(parsed.value)) {
        return { ok: false, error: `文件 ${path} 不是合法 YAML 映射` };
      }
      if (!nonEmptyStr(parsed.value.name)) return { ok: false, error: 'wren_project.yml 缺少非空字符串 name' };
      if (!nonEmptyStr(parsed.value.data_source)) {
        return { ok: false, error: 'wren_project.yml 缺少非空字符串 data_source' };
      }
      if (
        opts?.expectedDatasource &&
        parsed.value.data_source.trim().toLowerCase() !== opts.expectedDatasource.trim().toLowerCase()
      ) {
        return {
          ok: false,
          error: `wren_project.yml 的 data_source（${parsed.value.data_source}）与数据域数据源（${opts.expectedDatasource}）不一致`,
        };
      }
    } else if (norm === 'relationships.yml') {
      const parsed = parseYamlValue(content);
      if (!parsed.ok || !parsed.isMap || !isRecord(parsed.value) || !Array.isArray(parsed.value.relationships)) {
        return { ok: false, error: 'relationships.yml 必须是包含 relationships 数组的 YAML 映射' };
      }
    } else if (
      WREN_MODEL_PATH.test(norm) ||
      WREN_VIEW_PATH.test(norm) ||
      WREN_CUBE_PATH.test(norm) ||
      norm === 'knowledge/knowledge.yml'
    ) {
      const parsed = parseYamlValue(content);
      if (!parsed.ok || !parsed.isMap) return { ok: false, error: `文件 ${path} 不是合法 YAML 映射` };
    } else if (WREN_SQL_DOC_PATH.test(norm)) {
      if (!content.trim()) return { ok: false, error: `文件 ${path} 不能为空` };
    } else if (/\.ya?ml$/.test(norm)) {
      if (!parseYamlValue(content).ok) return { ok: false, error: `文件 ${path} 不是合法 YAML` };
    } else if (norm.endsWith('.json')) {
      try {
        JSON.parse(content);
      } catch {
        return { ok: false, error: `文件 ${path} 不是合法 JSON` };
      }
    }
  }
  return { ok: true };
}

function splitLooseFrontmatter(raw: string): { fields: Record<string, unknown>; body: string } {
  const text = stripBom(raw).replace(/\r\n/g, '\n');
  const openEnd = text.indexOf('\n');
  const firstLine = openEnd === -1 ? text : text.slice(0, openEnd);
  if (!/^---[ \t]*$/.test(firstLine)) return { fields: {}, body: text };
  let start = openEnd + 1;
  while (start <= text.length) {
    const end = text.indexOf('\n', start);
    const lineEnd = end === -1 ? text.length : end;
    if (/^---[ \t]*$/.test(text.slice(start, lineEnd))) {
      const parsed = parseYamlValue(text.slice(openEnd + 1, start));
      const body = end === -1 ? '' : text.slice(end + 1);
      return parsed.ok && parsed.isMap && isRecord(parsed.value)
        ? { fields: parsed.value, body }
        : { fields: {}, body: text };
    }
    if (end === -1) break;
    start = end + 1;
  }
  return { fields: {}, body: text };
}

const fileStem = (path: string) => (path.split('/').at(-1) ?? path).replace(/\.[^.]+$/, '');

function parseMarkdownContextDoc(path: string, raw: string): WrenContextDocument | null {
  const { fields, body } = splitLooseFrontmatter(raw);
  const { displayName } = splitHeading(body);
  const content = body.trim();
  if (!content) return null;
  const name = str(fields.title).trim() || str(fields.name).trim() || displayName || fileStem(path);
  return { path, name, content };
}

function parseSqlMarkdown(path: string, raw: string): WrenSqlExample | null {
  const { fields, body } = splitLooseFrontmatter(raw);
  const { body: withoutHeading, displayName } = splitHeading(body);
  const sqlFence = /```sql[ \t]*\n([\s\S]*?)```/i.exec(body) ?? /```[^\n]*\n([\s\S]*?)```/.exec(body);
  const sql = str(fields.sql).trim() || (sqlFence?.[1] ?? '').trim();
  const prose = withoutHeading.replace(/```[\s\S]*?```/g, '').trim();
  const firstProseLine =
    prose
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) ?? '';
  const nl =
    str(fields.nl).trim() ||
    str(fields.question).trim() ||
    str(fields.title).trim() ||
    displayName ||
    firstProseLine ||
    fileStem(path);
  const description = str(fields.description).trim() || (prose !== nl ? prose : '');
  if (!sql && !nl) return null;
  return { path, nl, sql, description };
}

function parseLegacyQueriesYaml(path: string, raw: string): WrenSqlExample[] {
  const parsed = parseYamlValue(raw);
  if (!parsed.ok) return [];
  const items = Array.isArray(parsed.value)
    ? parsed.value
    : isRecord(parsed.value) && Array.isArray(parsed.value.queries)
      ? parsed.value.queries
      : [];
  const out: WrenSqlExample[] = [];
  for (const item of items) {
    if (!isRecord(item)) continue;
    const nl = str(item.nl).trim() || str(item.question).trim() || str(item.name).trim();
    const sql = str(item.sql).trim();
    const description = str(item.description).trim();
    if (nl || sql) out.push({ path, nl, sql, description });
  }
  return out;
}

export function extractWrenProjectContext(projectFiles: Record<string, string>): WrenProjectContext {
  const rules: WrenContextDocument[] = [];
  const queries: WrenSqlExample[] = [];
  const glossary: WrenContextDocument[] = [];
  const metrics: WrenContextDocument[] = [];
  const caveats: WrenContextDocument[] = [];

  const entries = Object.entries(projectFiles)
    .flatMap(([rawPath, content]) => {
      const norm = normalizeWrenProjectPath(rawPath);
      return norm ? [{ norm, content }] : [];
    })
    .sort((a, b) => (a.norm < b.norm ? -1 : a.norm > b.norm ? 1 : 0));

  for (const { norm, content } of entries) {
    if (norm === 'instructions.md' || WREN_RULE_DOC_PATH.test(norm)) {
      const doc = parseMarkdownContextDoc(norm, content);
      if (doc) rules.push(doc);
    } else if (WREN_SQL_DOC_PATH.test(norm)) {
      const ex = parseSqlMarkdown(norm, content);
      if (ex) queries.push(ex);
    } else if (norm === 'queries.yml' || norm === 'queries.yaml') {
      queries.push(...parseLegacyQueriesYaml(norm, content));
    } else if (WREN_GLOSSARY_DOC_PATH.test(norm)) {
      const doc = parseMarkdownContextDoc(norm, content);
      if (doc) glossary.push(doc);
    } else if (WREN_METRICS_DOC_PATH.test(norm)) {
      const doc = parseMarkdownContextDoc(norm, content);
      if (doc) metrics.push(doc);
    } else if (WREN_CAVEATS_DOC_PATH.test(norm)) {
      const doc = parseMarkdownContextDoc(norm, content);
      if (doc) caveats.push(doc);
    }
  }

  return { rules, queries, glossary, metrics, caveats };
}

function findByName<T extends { name: string }>(items: readonly T[], name: string): T | null {
  const target = name.trim();
  if (!target) return null;
  return (
    items.find((x) => x.name === target) ?? items.find((x) => x.name.toLowerCase() === target.toLowerCase()) ?? null
  );
}

export function parseWrenMdl(mdlManifest: string): ParsedWrenMdl | null {
  let raw: unknown;
  try {
    raw = JSON.parse(mdlManifest);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;

  const models: WrenMdlModel[] = (Array.isArray(raw.models) ? raw.models : []).filter(isRecord).map((m) => ({
    name: str(m.name),
    description: readDescription(m),
    columns: (Array.isArray(m.columns) ? m.columns : []).filter(isRecord).map((c) => ({
      name: str(c.name),
      type: str(c.type),
      description: readDescription(c),
      isCalculated: c.isCalculated === true,
      notNull: c.notNull === true,
      relationship: typeof c.relationship === 'string' ? c.relationship : null,
      expression: typeof c.expression === 'string' ? c.expression : null,
      properties: isRecord(c.properties) ? c.properties : {},
    })),
    primaryKey: typeof m.primaryKey === 'string' && m.primaryKey ? m.primaryKey : null,
    refSql: typeof m.refSql === 'string' ? m.refSql : null,
    rowLevelAccessControls: (Array.isArray(m.rowLevelAccessControls) ? m.rowLevelAccessControls : [])
      .filter(isRecord)
      .map((r) => ({
        name: str(r.name),
        condition: str(r.condition),
        requiredProperties: (Array.isArray(r.requiredProperties) ? r.requiredProperties : [])
          .map((p) => (typeof p === 'string' ? p : isRecord(p) ? str(p.name) : ''))
          .filter((p) => p.length > 0),
      })),
    properties: isRecord(m.properties) ? m.properties : {},
  }));

  const views: WrenMdlView[] = (Array.isArray(raw.views) ? raw.views : []).filter(isRecord).map((v) => ({
    name: str(v.name),
    statement: str(v.statement),
    description: readDescription(v),
    properties: isRecord(v.properties) ? v.properties : {},
  }));

  const relationships: WrenMdlRelationship[] = (Array.isArray(raw.relationships) ? raw.relationships : [])
    .filter(isRecord)
    .map((r) => ({
      name: str(r.name),
      models: Array.isArray(r.models) ? r.models.filter((x): x is string => typeof x === 'string') : [],
      joinType: str(r.joinType),
      condition: str(r.condition),
      properties: isRecord(r.properties) ? r.properties : {},
    }));

  const rawCubes = Array.isArray(raw.cubes) ? raw.cubes : Array.isArray(raw.metrics) ? raw.metrics : [];
  const cubes: WrenMdlCube[] = rawCubes.filter(isRecord).map((c) => ({
    name: str(c.name),
    baseObject: str(c.baseObject) || str(c.model),
    description: readDescription(c),
    dimensions: Array.isArray(c.dimensions) ? c.dimensions : Array.isArray(c.dimension) ? c.dimension : [],
    measures: Array.isArray(c.measures) ? c.measures : Array.isArray(c.measure) ? c.measure : [],
    timeGrains: Array.isArray(c.timeGrains) ? c.timeGrains : Array.isArray(c.timeGrain) ? c.timeGrain : [],
    properties: isRecord(c.properties) ? c.properties : {},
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
      models.map((m) => ({
        name: m.name,
        description: m.description,
        columnCount: m.columns.length,
        primaryKey: m.primaryKey,
      })),
    describeModel: (name) => findByName(models, name),
    listCubes: () =>
      cubes.map((c) => ({
        name: c.name,
        baseObject: c.baseObject,
        description: c.description,
        dimensionCount: c.dimensions.length,
        measureCount: c.measures.length,
      })),
    describeCube: (name) => findByName(cubes, name),
    requiredSessionProperties: () =>
      [...new Set(models.flatMap((m) => m.rowLevelAccessControls.flatMap((r) => r.requiredProperties)))].sort(),
  };
}

export function isWrenSecretKey(key: string): boolean {
  const normalized = key
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
  return SUBSTRING_SECRET_KEYS.some((hint) => normalized.includes(hint)) || BOUNDARY_SECRET_RE.test(normalized);
}

export function maskWrenConnection(conn: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(conn).map(([k, v]) => [k, isWrenSecretKey(k) ? (v ? SECRET_MASK : '') : v]));
}

export function mergeWrenConnection(
  existing: Record<string, string>,
  incoming: Record<string, string>,
): Record<string, string> {
  return Object.fromEntries(Object.entries(incoming).map(([k, v]) => [k, v === SECRET_MASK ? (existing[k] ?? '') : v]));
}
