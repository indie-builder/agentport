import * as C from '@agentport/core';
import { assertServerEndpoint } from '@agentport/core/net-guard';
import { isRecord } from '@agentport/core/record';
import { repo } from '@agentport/db';
import type * as S from '@agentport/shared';

import type { RequestContext as Ctx } from '../../http/context.js';
import * as M from './common.js';

const K = repo.knowledge;
const BROWSE_TIMEOUT_MS = 10_000;
const BROWSE_MAX_BYTES = 2 * 1024 * 1024;
const NOTION_VERSION = '2026-03-11';
const FEISHU_AUTH_CODES = new Set([99991661, 99991663, 99991668]);
const ENDPOINT_IDENTITY_FIELDS = ['baseUrl', 'authMode', 'cloudId', 'email', 'appId'] as const;
const UNSUPPORTED_MESSAGE = '该连接器暂不支持远端目录浏览，请直接填写范围标识';

const enc = encodeURIComponent;
const trimSlash = (u: string) => u.replace(/\/+$/, '');
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const normEndpointVal = (v: unknown) => (typeof v === 'string' ? v.trim() || null : (v ?? null));
const rec = (v: unknown): Record<string, unknown> | undefined => (isRecord(v) ? v : undefined);
const idText = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : undefined;
const asArr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const parsePositiveInt = (raw: string | undefined, fallback: number): number => {
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : fallback;
};
const encodePathSegments = (path: string) =>
  path
    .split('/')
    .filter((s) => s && s !== '.' && s !== '..')
    .map(enc)
    .join('/');

type BrowseCtx = {
  c: Ctx;
  config: Record<string, unknown>;
  secrets: Record<string, string>;
  parentId: string | undefined;
  cursor: string | undefined;
};

type FetchJsonResult = { data: unknown; headers: Headers };

async function fetchRemoteJson(
  c: Ctx,
  url: string,
  init: { method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: unknown } = {},
): Promise<FetchJsonResult> {
  await assertServerEndpoint(url, {
    nodeEnv: c.config.NODE_ENV,
    allowlist: c.config.KNOWLEDGE_PRIVATE_HOST_ALLOWLIST,
    allowDevLocal: false,
  });
  let res: Response;
  try {
    const headers: Record<string, string> = { accept: 'application/json', ...init.headers };
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    res = await fetch(url, {
      method: init.method ?? 'GET',
      headers,
      ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(BROWSE_TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof DOMException && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      C.fail('UPSTREAM_FAILED', '远端数据源请求超时（10s），请确认网络与地址后重试', { cause: err, retryable: true });
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (/redirect/i.test(msg)) {
      C.fail('UPSTREAM_FAILED', '远端数据源返回了重定向，已出于安全策略拒绝', { cause: err });
    }
    C.fail('UPSTREAM_FAILED', '无法连接远端数据源，请检查地址与网络配置', { cause: err, retryable: true });
  }
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel();
    C.fail('UPSTREAM_FAILED', `远端数据源鉴权失败（HTTP ${res.status}），请检查凭证配置`);
  }
  if (!res.ok) {
    await res.body?.cancel();
    C.fail('UPSTREAM_FAILED', `远端数据源返回 HTTP ${res.status}`, { retryable: res.status >= 500 });
  }
  const bytes = await C.readCappedBytes(res, BROWSE_MAX_BYTES, '远端目录响应', {
    onExceeded: () => C.fail('UPSTREAM_FAILED', '远端目录响应体积超过限制'),
  });
  try {
    return { data: JSON.parse(new TextDecoder('utf-8').decode(bytes)), headers: res.headers };
  } catch (err) {
    C.fail('UPSTREAM_FAILED', '远端数据源返回了非 JSON 响应', { cause: err });
  }
}

function feishuBaseUrl(type: S.KnowledgeSourceBrowseInput['type'], config: Record<string, unknown>): string {
  const custom = optStr(config.baseUrl);
  if (custom) return trimSlash(custom);
  return type.startsWith('lark_') ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
}

async function feishuToken(c: Ctx, base: string, config: Record<string, unknown>, secrets: Record<string, string>) {
  const appId = optStr(config.appId);
  const appSecret = optStr(secrets.appSecret);
  if (!appId) M.bad('缺少 config.appId');
  if (!appSecret) M.bad('缺少凭证 appSecret');
  const { data } = await fetchRemoteJson(c, `${base}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    body: { app_id: appId, app_secret: appSecret },
  });
  const o = rec(data);
  const code = typeof o?.code === 'number' ? o.code : -1;
  if (code !== 0) {
    const detail = optStr(o?.msg) ?? `code=${code}`;
    C.fail(
      'UPSTREAM_FAILED',
      FEISHU_AUTH_CODES.has(code) ? `飞书/Lark 鉴权失败：${detail}` : `飞书/Lark 令牌获取失败：${detail}`,
    );
  }
  const token = optStr(o?.tenant_access_token);
  if (!token) C.fail('UPSTREAM_FAILED', '飞书/Lark 未返回 tenant_access_token');
  return token;
}

function unwrapFeishuData(
  data: unknown,
  label: string,
): { ok: true; data: Record<string, unknown> } | { ok: false; code: number; msg: string } {
  const o = rec(data);
  const code = typeof o?.code === 'number' ? o.code : -1;
  if (code !== 0) {
    const msg = optStr(o?.msg) ?? `${label} code=${code}`;
    if (FEISHU_AUTH_CODES.has(code)) C.fail('UPSTREAM_FAILED', `飞书/Lark 鉴权失败：${msg}`);
    return { ok: false, code, msg };
  }
  return { ok: true, data: rec(o?.data) ?? {} };
}

async function browseFeishuWiki(
  ctx: BrowseCtx,
  type: 'feishu_wiki' | 'lark_wiki',
): Promise<S.KnowledgeSourceBrowseResult> {
  const base = feishuBaseUrl(type, ctx.config);
  const token = await feishuToken(ctx.c, base, ctx.config, ctx.secrets);
  const headers = { authorization: `Bearer ${token}` };

  if (!ctx.parentId) {
    const qs = new URLSearchParams({ page_size: '50', ...(ctx.cursor && { page_token: ctx.cursor }) });
    const { data } = await fetchRemoteJson(ctx.c, `${base}/open-apis/wiki/v2/spaces?${qs.toString()}`, { headers });
    const parsed = unwrapFeishuData(data, 'wiki spaces');
    if (!parsed.ok) C.fail('UPSTREAM_FAILED', `读取飞书知识空间失败：${parsed.msg}`);
    const items: S.KnowledgeSourceResourceItem[] = [];
    for (const raw of asArr(parsed.data.items)) {
      const s = rec(raw);
      const id = idText(s?.space_id);
      if (!id) continue;
      items.push({
        externalId: id,
        name: optStr(s?.name) ?? id,
        kind: 'wiki_space',
        hasChildren: true,
        parentId: null,
        url: null,
      });
    }
    const nextCursor = parsed.data.has_more === true ? (optStr(parsed.data.page_token) ?? null) : null;
    return { supported: true, items, nextCursor };
  }

  const fetchNodes = async (spaceId: string, parentNodeToken?: string) => {
    const qs = new URLSearchParams({
      page_size: '50',
      ...(parentNodeToken && { parent_node_token: parentNodeToken }),
      ...(ctx.cursor && { page_token: ctx.cursor }),
    });
    const { data } = await fetchRemoteJson(
      ctx.c,
      `${base}/open-apis/wiki/v2/spaces/${enc(spaceId)}/nodes?${qs.toString()}`,
      {
        headers,
      },
    );
    return unwrapFeishuData(data, 'wiki nodes');
  };

  let parsed: ReturnType<typeof unwrapFeishuData>;
  const sepIdx = ctx.parentId.indexOf(':');
  if (sepIdx > 0) {
    parsed = await fetchNodes(ctx.parentId.slice(0, sepIdx), ctx.parentId.slice(sepIdx + 1));
  } else {
    parsed = await fetchNodes(ctx.parentId);
    if (!parsed.ok) {
      const nodeRes = await fetchRemoteJson(
        ctx.c,
        `${base}/open-apis/wiki/v2/spaces/get_node?token=${enc(ctx.parentId)}`,
        { headers },
      );
      const nodeParsed = unwrapFeishuData(nodeRes.data, 'wiki node');
      const resolvedSpace = nodeParsed.ok ? idText(rec(nodeParsed.data.node)?.space_id) : undefined;
      if (resolvedSpace) parsed = await fetchNodes(resolvedSpace, ctx.parentId);
    }
  }
  if (!parsed.ok) C.fail('UPSTREAM_FAILED', `读取飞书知识节点失败：${parsed.msg}`);
  const items: S.KnowledgeSourceResourceItem[] = [];
  for (const raw of asArr(parsed.data.items)) {
    const n = rec(raw);
    const id = idText(n?.node_token);
    if (!id) continue;
    items.push({
      externalId: id,
      name: optStr(n?.title) ?? id,
      kind: 'wiki_node',
      hasChildren: n?.has_child === true,
      parentId: ctx.parentId,
      url: null,
    });
  }
  const nextCursor = parsed.data.has_more === true ? (optStr(parsed.data.page_token) ?? null) : null;
  return { supported: true, items, nextCursor };
}

async function browseFeishuDrive(
  ctx: BrowseCtx,
  type: 'feishu_drive' | 'lark_drive',
): Promise<S.KnowledgeSourceBrowseResult> {
  const base = feishuBaseUrl(type, ctx.config);
  const token = await feishuToken(ctx.c, base, ctx.config, ctx.secrets);
  const qs = new URLSearchParams({
    page_size: '50',
    ...(ctx.parentId && { folder_token: ctx.parentId }),
    ...(ctx.cursor && { page_token: ctx.cursor }),
  });
  const { data } = await fetchRemoteJson(ctx.c, `${base}/open-apis/drive/v1/files?${qs.toString()}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  const parsed = unwrapFeishuData(data, 'drive files');
  if (!parsed.ok) C.fail('UPSTREAM_FAILED', `读取飞书云盘目录失败：${parsed.msg}`);
  const items: S.KnowledgeSourceResourceItem[] = [];
  for (const raw of asArr(parsed.data.files)) {
    const f = rec(raw);
    if (f?.type !== 'folder') continue;
    const id = idText(f.token);
    if (!id) continue;
    items.push({
      externalId: id,
      name: optStr(f.name) ?? id,
      kind: 'drive_folder',
      hasChildren: true,
      parentId: ctx.parentId ?? null,
      url: optStr(f.url) ?? null,
    });
  }
  const nextCursor = parsed.data.has_more === true ? (optStr(parsed.data.next_page_token) ?? null) : null;
  return { supported: true, items, nextCursor };
}

const notionPlainText = (items: unknown): string =>
  asArr(items)
    .map((el) => optStr(rec(el)?.plain_text) ?? '')
    .join('')
    .trim();

function notionItemTitle(item: Record<string, unknown>): string | undefined {
  const props = rec(item.properties);
  if (props) {
    for (const v of Object.values(props)) {
      const p = rec(v);
      if (p?.type === 'title') {
        const text = notionPlainText(p.title);
        if (text) return text;
      }
    }
  }
  return notionPlainText(item.title) || undefined;
}

async function browseNotion(ctx: BrowseCtx): Promise<S.KnowledgeSourceBrowseResult> {
  const apiKey = optStr(ctx.secrets.apiKey);
  if (!apiKey) M.bad('缺少凭证 apiKey');
  const base = trimSlash(optStr(ctx.config.baseUrl) ?? 'https://api.notion.com');
  const headers = { authorization: `Bearer ${apiKey}`, 'notion-version': NOTION_VERSION };

  if (!ctx.parentId) {
    const { data } = await fetchRemoteJson(ctx.c, `${base}/v1/search`, {
      method: 'POST',
      headers,
      body: { page_size: 50, ...(ctx.cursor && { start_cursor: ctx.cursor }) },
    });
    const o = rec(data) ?? {};
    const items: S.KnowledgeSourceResourceItem[] = [];
    for (const raw of asArr(o.results)) {
      const r = rec(raw);
      const id = idText(r?.id);
      const obj = optStr(r?.object);
      if (!r || !id || (obj !== 'page' && obj !== 'database' && obj !== 'data_source')) continue;
      const kind =
        obj === 'database' ? 'notion_database' : obj === 'data_source' ? 'notion_data_source' : 'notion_page';
      items.push({
        externalId: id,
        name: notionItemTitle(r) ?? id,
        kind,
        hasChildren: obj === 'page',
        parentId: null,
        url: optStr(r.url) ?? null,
      });
    }
    const nextCursor = o.has_more === true ? (optStr(o.next_cursor) ?? null) : null;
    return { supported: true, items, nextCursor };
  }

  const qs = new URLSearchParams({ page_size: '50', ...(ctx.cursor && { start_cursor: ctx.cursor }) });
  const { data } = await fetchRemoteJson(ctx.c, `${base}/v1/blocks/${enc(ctx.parentId)}/children?${qs.toString()}`, {
    headers,
  });
  const o = rec(data) ?? {};
  const items: S.KnowledgeSourceResourceItem[] = [];
  for (const raw of asArr(o.results)) {
    const b = rec(raw);
    const id = idText(b?.id);
    const bType = optStr(b?.type);
    if (!b || !id || (bType !== 'child_page' && bType !== 'child_database')) continue;
    items.push({
      externalId: id,
      name: optStr(rec(b[bType])?.title) ?? id,
      kind: bType === 'child_database' ? 'notion_database' : 'notion_page',
      hasChildren: bType === 'child_page' && b.has_children !== false,
      parentId: ctx.parentId,
      url: null,
    });
  }
  const nextCursor = o.has_more === true ? (optStr(o.next_cursor) ?? null) : null;
  return { supported: true, items, nextCursor };
}

function extractQueryCursor(nextLink: string | undefined): string | null {
  if (!nextLink) return null;
  try {
    return new URL(nextLink, 'https://placeholder.local').searchParams.get('cursor');
  } catch {
    return null;
  }
}

async function browseConfluence(ctx: BrowseCtx): Promise<S.KnowledgeSourceBrowseResult> {
  const baseUrl = optStr(ctx.config.baseUrl);
  if (!baseUrl) M.bad('缺少 config.baseUrl');
  const parsedSite = URL.parse(baseUrl);
  if (!parsedSite) M.bad('config.baseUrl 不是合法 URL');
  const authMode = optStr(ctx.config.authMode) ?? (optStr(ctx.secrets.pat) ? 'dc_pat' : 'cloud_basic');
  if (authMode !== 'cloud_basic' && authMode !== 'cloud_scoped' && authMode !== 'dc_pat') {
    M.bad('config.authMode 必须是 cloud_basic、cloud_scoped 或 dc_pat');
  }
  const cleanSite = trimSlash(baseUrl);
  let apiBase: string;
  let authorization: string;
  const isDc = authMode === 'dc_pat';
  if (isDc) {
    const pat = optStr(ctx.secrets.pat);
    if (!pat) M.bad('缺少凭证 pat');
    apiBase = `${cleanSite}/rest/api`;
    authorization = `Bearer ${pat}`;
  } else {
    const email = optStr(ctx.config.email);
    const apiToken = optStr(ctx.secrets.apiToken);
    if (!email) M.bad('缺少 config.email');
    if (!apiToken) M.bad('缺少凭证 apiToken');
    authorization = `Basic ${Buffer.from(`${email}:${apiToken}`).toString('base64')}`;
    if (authMode === 'cloud_scoped') {
      const cloudId = optStr(ctx.config.cloudId);
      if (!cloudId) M.bad('缺少 config.cloudId');
      apiBase = `https://api.atlassian.com/ex/confluence/${enc(cloudId)}/wiki/api/v2`;
    } else {
      apiBase = `${trimSlash(parsedSite.pathname).endsWith('/wiki') ? cleanSite : `${cleanSite}/wiki`}/api/v2`;
    }
  }
  const headers = { authorization };
  const pageUrl = (links: unknown) => {
    const webui = optStr(rec(links)?.webui);
    if (!webui) return null;
    try {
      return new URL(webui, `${cleanSite}/`).href;
    } catch {
      return null;
    }
  };

  if (!ctx.parentId) {
    if (isDc) {
      const start = parsePositiveInt(ctx.cursor, 0);
      const { data } = await fetchRemoteJson(ctx.c, `${apiBase}/space?limit=50&start=${start}`, { headers });
      const o = rec(data) ?? {};
      const results = asArr(o.results);
      const items: S.KnowledgeSourceResourceItem[] = [];
      for (const raw of results) {
        const s = rec(raw);
        const id = idText(s?.id) ?? optStr(s?.key);
        if (!s || !id) continue;
        items.push({
          externalId: id,
          name: optStr(s.name) ?? optStr(s.key) ?? id,
          kind: 'confluence_space',
          hasChildren: true,
          parentId: null,
          url: pageUrl(s._links),
        });
      }
      const nextCursor = optStr(rec(o._links)?.next) ? String(start + results.length) : null;
      return { supported: true, items, nextCursor };
    }
    const qs = new URLSearchParams({ limit: '50', ...(ctx.cursor && { cursor: ctx.cursor }) });
    const { data } = await fetchRemoteJson(ctx.c, `${apiBase}/spaces?${qs.toString()}`, { headers });
    const o = rec(data) ?? {};
    const items: S.KnowledgeSourceResourceItem[] = [];
    for (const raw of asArr(o.results)) {
      const s = rec(raw);
      const id = idText(s?.id);
      if (!s || !id) continue;
      items.push({
        externalId: id,
        name: optStr(s.name) ?? optStr(s.key) ?? id,
        kind: 'confluence_space',
        hasChildren: true,
        parentId: null,
        url: pageUrl(s._links),
      });
    }
    return { supported: true, items, nextCursor: extractQueryCursor(optStr(rec(o._links)?.next)) };
  }

  if (isDc) {
    const start = parsePositiveInt(ctx.cursor, 0);
    let spaceKey = ctx.parentId;
    if (/^\d+$/.test(ctx.parentId)) {
      const spacesRes = await fetchRemoteJson(ctx.c, `${apiBase}/space?limit=100`, { headers });
      const match = asArr(rec(spacesRes.data)?.results)
        .map(rec)
        .find((s) => idText(s?.id) === ctx.parentId);
      const resolvedKey = optStr(match?.key);
      if (resolvedKey) spaceKey = resolvedKey;
    }
    const { data } = await fetchRemoteJson(
      ctx.c,
      `${apiBase}/space/${enc(spaceKey)}/content/page?limit=50&start=${start}`,
      { headers },
    );
    const o = rec(data) ?? {};
    const results = asArr(o.results);
    const items: S.KnowledgeSourceResourceItem[] = [];
    for (const raw of results) {
      const p = rec(raw);
      const id = idText(p?.id);
      if (!p || !id) continue;
      items.push({
        externalId: id,
        name: optStr(p.title) ?? id,
        kind: 'confluence_page',
        hasChildren: false,
        parentId: ctx.parentId,
        url: pageUrl(p._links),
      });
    }
    const nextCursor = optStr(rec(o._links)?.next) ? String(start + results.length) : null;
    return { supported: true, items, nextCursor };
  }

  const qs = new URLSearchParams({ status: 'current', limit: '50', ...(ctx.cursor && { cursor: ctx.cursor }) });
  const { data } = await fetchRemoteJson(ctx.c, `${apiBase}/spaces/${enc(ctx.parentId)}/pages?${qs.toString()}`, {
    headers,
  });
  const o = rec(data) ?? {};
  const items: S.KnowledgeSourceResourceItem[] = [];
  for (const raw of asArr(o.results)) {
    const p = rec(raw);
    const id = idText(p?.id);
    if (!p || !id) continue;
    items.push({
      externalId: id,
      name: optStr(p.title) ?? id,
      kind: 'confluence_page',
      hasChildren: false,
      parentId: ctx.parentId,
      url: pageUrl(p._links),
    });
  }
  return { supported: true, items, nextCursor: extractQueryCursor(optStr(rec(o._links)?.next)) };
}

async function browseGithub(ctx: BrowseCtx): Promise<S.KnowledgeSourceBrowseResult> {
  const token = optStr(ctx.secrets.token);
  if (!token) M.bad('缺少凭证 token');
  const apiBase = trimSlash(optStr(ctx.config.baseUrl) ?? 'https://api.github.com');
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'agentport-knowledge/1.0',
  };

  if (!ctx.parentId) {
    const page = Math.max(1, parsePositiveInt(ctx.cursor, 1));
    const org = optStr(ctx.config.org);
    const endpoint = org
      ? `${apiBase}/orgs/${enc(org)}/repos?per_page=50&page=${page}&sort=updated`
      : `${apiBase}/user/repos?per_page=50&page=${page}&sort=updated`;
    const { data } = await fetchRemoteJson(ctx.c, endpoint, { headers });
    const rows = asArr(data);
    const items: S.KnowledgeSourceResourceItem[] = [];
    for (const raw of rows) {
      const r = rec(raw);
      const fullName = optStr(r?.full_name);
      if (!r || !fullName) continue;
      items.push({
        externalId: fullName,
        name: fullName,
        kind: 'github_repo',
        hasChildren: true,
        parentId: null,
        url: optStr(r.html_url) ?? null,
      });
    }
    return { supported: true, items, nextCursor: rows.length >= 50 ? String(page + 1) : null };
  }

  const colonIdx = ctx.parentId.indexOf(':');
  const repoPart = colonIdx >= 0 ? ctx.parentId.slice(0, colonIdx) : ctx.parentId;
  const dirPart = colonIdx >= 0 ? ctx.parentId.slice(colonIdx + 1) : '';
  const [owner, repoName, ...extra] = repoPart.split('/');
  if (!owner || !repoName) M.bad('GitHub 仓库标识格式应为 owner/repo');
  const relPath = [dirPart, ...extra].filter(Boolean).join('/');
  const encodedPath = relPath ? `/${encodePathSegments(relPath)}` : '';
  const ref = optStr(ctx.config.ref);
  const qs = ref ? `?ref=${enc(ref)}` : '';
  const { data } = await fetchRemoteJson(
    ctx.c,
    `${apiBase}/repos/${enc(owner)}/${enc(repoName)}/contents${encodedPath}${qs}`,
    { headers },
  );
  const items: S.KnowledgeSourceResourceItem[] = [];
  for (const raw of asArr(data)) {
    const entry = rec(raw);
    if (entry?.type !== 'dir') continue;
    const p = optStr(entry.path);
    if (!p) continue;
    items.push({
      externalId: `${owner}/${repoName}:${p}`,
      name: optStr(entry.name) ?? p,
      kind: 'github_repo',
      hasChildren: true,
      parentId: ctx.parentId,
      url: optStr(entry.html_url) ?? null,
    });
  }
  return { supported: true, items, nextCursor: null };
}

async function browseGitlab(ctx: BrowseCtx): Promise<S.KnowledgeSourceBrowseResult> {
  const token = optStr(ctx.secrets.token);
  if (!token) M.bad('缺少凭证 token');
  const rawBase = optStr(ctx.config.baseUrl) ?? 'https://gitlab.com';
  const parsed = URL.parse(rawBase);
  if (!parsed) M.bad('config.baseUrl 不是合法 URL');
  const clean = trimSlash(rawBase);
  const apiBase = /\/api\/v4\/?$/.test(parsed.pathname) ? clean : `${clean}/api/v4`;
  const headers = { 'private-token': token };
  const page = Math.max(1, parsePositiveInt(ctx.cursor, 1));

  if (!ctx.parentId) {
    const { data, headers: resHeaders } = await fetchRemoteJson(
      ctx.c,
      `${apiBase}/projects?membership=true&simple=true&per_page=50&page=${page}`,
      { headers },
    );
    const rows = asArr(data);
    const items: S.KnowledgeSourceResourceItem[] = [];
    for (const raw of rows) {
      const p = rec(raw);
      const id = idText(p?.id);
      if (!p || !id) continue;
      items.push({
        externalId: id,
        name: optStr(p.path_with_namespace) ?? optStr(p.name) ?? id,
        kind: 'gitlab_project',
        hasChildren: true,
        parentId: null,
        url: optStr(p.web_url) ?? null,
      });
    }
    const nextHdr = parsePositiveInt(resHeaders.get('x-next-page') ?? undefined, 0);
    const nextCursor = nextHdr > page ? String(nextHdr) : rows.length >= 50 ? String(page + 1) : null;
    return { supported: true, items, nextCursor };
  }

  const colonIdx = ctx.parentId.indexOf(':');
  const projectId = colonIdx >= 0 ? ctx.parentId.slice(0, colonIdx) : ctx.parentId;
  const subPath = colonIdx >= 0 ? ctx.parentId.slice(colonIdx + 1) : '';
  const ref = optStr(ctx.config.ref);
  const qs = new URLSearchParams({
    per_page: '50',
    page: String(page),
    ...(subPath && { path: subPath }),
    ...(ref && { ref }),
  });
  const { data, headers: resHeaders } = await fetchRemoteJson(
    ctx.c,
    `${apiBase}/projects/${enc(projectId)}/repository/tree?${qs.toString()}`,
    { headers },
  );
  const rows = asArr(data);
  const items: S.KnowledgeSourceResourceItem[] = [];
  for (const raw of rows) {
    const e = rec(raw);
    if (e?.type !== 'tree') continue;
    const p = optStr(e.path);
    if (!p) continue;
    items.push({
      externalId: `${projectId}:${p}`,
      name: optStr(e.name) ?? p,
      kind: 'gitlab_project',
      hasChildren: true,
      parentId: ctx.parentId,
      url: null,
    });
  }
  const nextHdr = parsePositiveInt(resHeaders.get('x-next-page') ?? undefined, 0);
  const nextCursor = nextHdr > page ? String(nextHdr) : rows.length >= 50 ? String(page + 1) : null;
  return { supported: true, items, nextCursor };
}

async function browseYuque(ctx: BrowseCtx): Promise<S.KnowledgeSourceBrowseResult> {
  const apiToken = optStr(ctx.secrets.apiToken);
  if (!apiToken) M.bad('缺少凭证 apiToken');
  const base = trimSlash(optStr(ctx.config.baseUrl) ?? 'https://www.yuque.com');
  const headers = { 'x-auth-token': apiToken, 'user-agent': 'agentport-knowledge/1.0' };

  if (!ctx.parentId) {
    const offset = parsePositiveInt(ctx.cursor, 0);
    const group = optStr(ctx.config.group);
    let endpoint: string;
    if (group) {
      endpoint = `${base}/api/v2/groups/${enc(group)}/repos?offset=${offset}&limit=50`;
    } else {
      let login = optStr(ctx.config.login);
      if (!login) {
        const userRes = await fetchRemoteJson(ctx.c, `${base}/api/v2/user`, { headers });
        login = optStr(rec(rec(userRes.data)?.data)?.login);
      }
      if (!login) C.fail('UPSTREAM_FAILED', '无法获取语雀当前用户 login，请在配置中指定 login 或 group');
      endpoint = `${base}/api/v2/users/${enc(login)}/repos?offset=${offset}&limit=50`;
    }
    const { data } = await fetchRemoteJson(ctx.c, endpoint, { headers });
    const rows = asArr(rec(data)?.data);
    const items: S.KnowledgeSourceResourceItem[] = [];
    for (const raw of rows) {
      const r = rec(raw);
      const id = idText(r?.id);
      if (!r || !id) continue;
      const ns = optStr(r.namespace);
      items.push({
        externalId: id,
        name: optStr(r.name) ?? optStr(r.slug) ?? id,
        kind: 'yuque_repo',
        hasChildren: false,
        parentId: null,
        url: ns ? `${base}/${encodePathSegments(ns)}` : null,
      });
    }
    return { supported: true, items, nextCursor: rows.length >= 50 ? String(offset + rows.length) : null };
  }

  return { supported: true, items: [], nextCursor: null };
}

function nonEmptySecrets(raw: Record<string, string> | undefined): Record<string, string> {
  if (!raw) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) if (v.trim()) out[k] = v;
  return out;
}

export async function browseSourceResources(
  c: Ctx,
  baseId: string,
  input: S.KnowledgeSourceBrowseInput,
): Promise<S.KnowledgeSourceBrowseResult> {
  const base = await M.authBase(c, baseId, 'knowledge.sources.manage');
  const draftConfig = input.config ?? {};
  let config: Record<string, unknown> = { ...draftConfig };
  const draftSecrets = nonEmptySecrets(input.secrets);
  let secrets: Record<string, string> = { ...draftSecrets };

  if (input.connectionId) {
    const saved = await K.getSource(c.db, input.connectionId);
    if (!saved || saved.baseId !== base.id) M.notFound('来源');
    if (saved.type !== input.type) M.bad('来源连接类型与请求不一致');
    if (saved.secretsEncrypted) {
      let stored: Record<string, string>;
      try {
        stored = await C.decryptSecrets(saved.secretsEncrypted, c.config.APP_SECRET_KEY);
      } catch {
        M.bad('已保存的凭证无法解密，请重新填写');
      }
      const reusedSavedSecret = Object.keys(stored).some((k) => !(k in draftSecrets));
      if (reusedSavedSecret) {
        for (const field of ENDPOINT_IDENTITY_FIELDS) {
          if (
            field in draftConfig &&
            draftConfig[field] !== undefined &&
            normEndpointVal(draftConfig[field]) !== normEndpointVal(saved.config[field])
          ) {
            M.bad(`复用已保存凭证时不能修改 config.${field}，请重新填写完整凭证`);
          }
        }
      }
      secrets = { ...stored, ...draftSecrets };
    }
    config = { ...saved.config, ...draftConfig };
  }

  const ctx: BrowseCtx = {
    c,
    config,
    secrets,
    parentId: optStr(input.parentId),
    cursor: optStr(input.cursor),
  };

  switch (input.type) {
    case 'feishu_wiki':
    case 'lark_wiki':
      return browseFeishuWiki(ctx, input.type);
    case 'feishu_drive':
    case 'lark_drive':
      return browseFeishuDrive(ctx, input.type);
    case 'notion':
      return browseNotion(ctx);
    case 'confluence':
      return browseConfluence(ctx);
    case 'github':
      return browseGithub(ctx);
    case 'gitlab':
      return browseGitlab(ctx);
    case 'yuque':
      return browseYuque(ctx);
    case 'feed':
    case 'dingtalk':
    case 'ima':
    case 'seafile':
    case 'nextcloud':
    case 'wecom_drive':
    case 'upload':
    case 'url':
    case 'manual':
      return { supported: false, items: [], nextCursor: null, message: UNSUPPORTED_MESSAGE };
  }
}
