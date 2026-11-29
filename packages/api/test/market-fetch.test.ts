import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { createServer, type Server } from 'node:http';
import { stubGlobal, unstubAllGlobals, waitForAssertion } from './native.js';

const SEARCH_TTL_MS = 5 * 60 * 1000;
const LEADERBOARD_TTL_MS = 10 * 60 * 1000;
const SEARCH_SKILL = {
  id: 'owner/repo/skill',
  source: 'owner/repo',
  skillId: 'skill',
  name: 'Skill',
  installs: 1_234,
};
const LEADERBOARD_HTML =
  '<a href="/owner/repo/skill"><h3>Skill</h3><span class="font-mono text-sm text-foreground">1.2K</span></a>';
const leaderboardRow = (
  rank: number,
  owner: string,
  repo: string,
  skill: string,
  installs: string,
) => `
  <a class="group grid" href="/${owner}/${repo}/${skill}">
    <div class="min-w-7"><span class="text-sm font-mono">${rank}</span></div>
    <div class="lg:col-span-11">
      <h3 class="font-semibold text-foreground truncate whitespace-nowrap">${skill}</h3>
      <p class="text-xs font-mono truncate">${owner}/${repo}</p>
    </div>
    <div class="lg:col-span-2 text-right">
      <span class="font-mono text-sm text-foreground">${installs}</span>
    </div>
  </a>`;

let server: Server;
let baseUrl: string;
let mode: 'fail' | 'ok';
let leaderboardHtml: string;
let state: { requests: number; closed: number };

beforeEach(async () => {
  mode = 'fail';
  leaderboardHtml = LEADERBOARD_HTML;
  state = { requests: 0, closed: 0 };
  const current = state;
  server = createServer((req, res) => {
    current.requests++;
    if (mode === 'fail') {
      res.writeHead(503, { 'content-type': 'text/plain' });
      // 不结束响应体：只有客户端消费或取消 body 才会释放连接。
      res.write('upstream unavailable');
      res.on('close', () => current.closed++);
      return;
    }
    if (req.url?.startsWith('/api/search')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ skills: [SEARCH_SKILL] }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(leaderboardHtml);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;

  const nativeFetch = globalThis.fetch;
  stubGlobal(
    'fetch',
    Object.assign(
      (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input : input.url,
        );
        return nativeFetch(new URL(`${url.pathname}${url.search}`, baseUrl), init);
      },
      { preconnect: nativeFetch.preconnect },
    ) satisfies typeof fetch,
  );
});

afterEach(async () => {
  unstubAllGlobals();
  mock.restore();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

let market: Promise<
  typeof import('../src/modules/market/search.js') &
    typeof import('../src/modules/market/leaderboard.js')
>;

function loadMarket() {
  market ??= (async () => {
    const search = await import('../src/modules/market/search.js');
    const leaderboard = await import('../src/modules/market/leaderboard.js');
    return { ...search, ...leaderboard };
  })();
  return market;
}

describe('market fetch failure handling', () => {
  it('fails search without cache and releases the 503 connection', async () => {
    const { searchMarket } = await loadMarket();

    const error = await searchMarket('offline').catch((err: unknown) => err);

    expect(error).toMatchObject({ code: 'UPSTREAM_FAILED', retryable: true });
    await waitForAssertion(() => expect(state.closed).toBe(1));
  });

  it('fails leaderboard without cache and releases the 503 connection', async () => {
    const { fetchLeaderboard } = await loadMarket();

    const error = await fetchLeaderboard('hot').catch((err: unknown) => err);

    expect(error).toMatchObject({ code: 'UPSTREAM_FAILED', retryable: true });
    await waitForAssertion(() => expect(state.closed).toBe(1));
  });

  it('keeps stale search data and releases the 503 connection', async () => {
    const { searchMarket } = await loadMarket();
    const start = Date.now();
    const now = spyOn(Date, 'now').mockReturnValue(start);
    mode = 'ok';
    const first = await searchMarket('stale');
    mode = 'fail';
    now.mockReturnValue(start + SEARCH_TTL_MS);

    const second = await searchMarket('stale');

    expect(second).toEqual(first);
    expect(state.requests).toBe(2);
    await waitForAssertion(() => expect(state.closed).toBe(1));
  });

  it('keeps stale leaderboard data and releases the 503 connection', async () => {
    const { fetchLeaderboard } = await loadMarket();
    const start = Date.now();
    const now = spyOn(Date, 'now').mockReturnValue(start);
    mode = 'ok';
    const first = await fetchLeaderboard('trending');
    mode = 'fail';
    now.mockReturnValue(start + LEADERBOARD_TTL_MS);

    const second = await fetchLeaderboard('trending');

    expect(second).toEqual(first);
    expect(state.requests).toBe(2);
    await waitForAssertion(() => expect(state.closed).toBe(1));
  });
});

describe('market fetch success caching', () => {
  it('returns search results and serves a fresh cache without fetching again', async () => {
    const { searchMarket } = await loadMarket();
    mode = 'ok';

    const first = await searchMarket('fresh');
    const second = await searchMarket('fresh');

    expect(first).toEqual([
      {
        id: SEARCH_SKILL.id,
        source: SEARCH_SKILL.source,
        slug: SEARCH_SKILL.skillId,
        name: SEARCH_SKILL.name,
        installs: SEARCH_SKILL.installs,
      },
    ]);
    expect(second).toEqual(first);
    expect(state.requests).toBe(1);
  });

  it('returns leaderboard rows and serves a fresh cache without fetching again', async () => {
    const { fetchLeaderboard } = await loadMarket();
    mode = 'ok';

    const first = await fetchLeaderboard('all-time');
    const second = await fetchLeaderboard('all-time');

    expect(first).toEqual([
      {
        id: 'owner/repo/skill',
        source: 'owner/repo',
        slug: 'skill',
        name: 'Skill',
        installs: 1_200,
      },
    ]);
    expect(second).toEqual(first);
    expect(state.requests).toBe(1);
  });

  it('parses shorthand install counts, deduplicates ids and skips invalid rows', async () => {
    const { fetchLeaderboard } = await loadMarket();
    mode = 'ok';
    leaderboardHtml = `<!doctype html><html><body>
      <nav><a href="/docs">Docs</a></nav>
      <main>
        ${leaderboardRow(1, 'vercel-labs', 'skills', 'find-skills', '4.0M')}
        ${leaderboardRow(2, 'mattpocock', 'skills', 'grill-me', '60.7K')}
        ${leaderboardRow(3, 'vercel-labs', 'skills', 'find-skills', '99')}
        <a href="/broken/repo/skill"><h3>broken</h3><span class="font-mono text-sm text-foreground">n/a</span></a>
        ${leaderboardRow(4, 'x', 'y', 'z', '?')}
      </main>
    </body></html>`;

    expect(await fetchLeaderboard('hot')).toEqual([
      {
        id: 'vercel-labs/skills/find-skills',
        source: 'vercel-labs/skills',
        slug: 'find-skills',
        name: 'find-skills',
        installs: 4_000_000,
      },
      {
        id: 'mattpocock/skills/grill-me',
        source: 'mattpocock/skills',
        slug: 'grill-me',
        name: 'grill-me',
        installs: 60_700,
      },
    ]);
  });
});
