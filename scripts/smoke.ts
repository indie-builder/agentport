export interface SmokeOptions {
  baseUrl?: string;
  adminUser?: string;
  adminPassword?: string;
  platformMcpToken?: string;
}

export async function runSmoke(opts?: SmokeOptions): Promise<void> {
  const baseUrl = opts?.baseUrl || process.env.BASE_URL || 'http://localhost:3000';
  const adminUser = opts?.adminUser || process.env.ADMIN_USER || 'admin';
  const adminPassword = opts?.adminPassword ?? process.env.ADMIN_PASSWORD ?? '';
  const platformMcpToken = opts?.platformMcpToken ?? process.env.PLATFORM_MCP_TOKEN ?? '';

  const request = async (
    method: 'GET' | 'POST',
    path: string,
    init?: Omit<RequestInit, 'method'>,
  ): Promise<{ res: Response; body: string }> => {
    let res: Response;
    try {
      res = await fetch(`${baseUrl}${path}`, {
        ...init,
        method,
        redirect: 'manual',
      });
    } catch (err) {
      throw new Error(`${method} ${path} 请求失败（BASE_URL=${baseUrl}）`, { cause: err });
    }
    return { res, body: await res.text() };
  };

  const check = async (
    method: 'GET' | 'POST',
    path: string,
    expected: number,
    init?: Omit<RequestInit, 'method'>,
  ): Promise<{ res: Response; body: string }> => {
    const result = await request(method, path, init);
    if (result.res.status !== expected) {
      throw new Error(`${method} ${path} 期望 ${expected}，实际 ${result.res.status}：${result.body}`);
    }
    console.log(`ok  ${method} ${path} -> ${result.res.status}`);
    return result;
  };

  for (const path of ['/health/live', '/health/ready']) {
    await check('GET', path, 200);
  }
  if (!adminPassword) {
    throw new Error('ADMIN_PASSWORD 未设置');
  }

  const login = await check('POST', '/api/auth/login', 200, {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: adminUser, password: adminPassword }),
  });
  const cookie = (
    login.res.headers.getSetCookie()[0]?.split(';')[0] ??
    login.res.headers.get('set-cookie')?.split(';')[0] ??
    ''
  ).trim();
  if (!cookie) {
    throw new Error('登录响应没有 Set-Cookie');
  }

  await check('GET', '/health/metrics', 401);
  for (const path of ['/health/metrics', '/api/servers', '/api/agents', '/api/runs?limit=1']) {
    await check('GET', path, 200, { headers: { Cookie: cookie } });
  }

  const mcpHeaders = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  const mcpProbe = await request('POST', '/mcp', {
    headers: mcpHeaders,
    body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
  });
  if (mcpProbe.res.status === 401) {
    console.log('ok  POST /mcp 无 token 被拒 (401)');
  } else if (mcpProbe.res.status === 404) {
    console.log('ok  POST /mcp 未启用 (404)');
  } else {
    throw new Error(`POST /mcp 期望 401/404，实际 ${mcpProbe.res.status}：${mcpProbe.body}`);
  }

  if (platformMcpToken) {
    if (mcpProbe.res.status !== 401) {
      throw new Error(`设置了 PLATFORM_MCP_TOKEN 但 /mcp 返回 ${mcpProbe.res.status}`);
    }
    const mcpAuthHeaders = {
      ...mcpHeaders,
      authorization: `Bearer ${platformMcpToken}`,
    };
    const initRes = await check('POST', '/mcp', 200, {
      headers: mcpAuthHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2026-07-28',
          capabilities: {},
          clientInfo: { name: 'smoke', version: '1' },
        },
      }),
    });
    if (!initRes.body.includes('"serverInfo"')) {
      throw new Error(`initialize 响应缺 serverInfo：${initRes.body}`);
    }
    const toolsRes = await check('POST', '/mcp', 200, {
      headers: mcpAuthHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    if (!/"tools"|"code":-32601/.test(toolsRes.body)) {
      throw new Error(`tools/list 响应既无 tools 也无 -32601：${toolsRes.body}`);
    }
  }

  console.log('SMOKE OK');
}

if (import.meta.main) {
  try {
    await runSmoke();
  } catch (err) {
    console.error(`SMOKE FAIL: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
