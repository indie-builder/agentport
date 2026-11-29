import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { newId, repo } from '@agentport/db';
import type { Agent, Server } from '@agentport/shared';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { sql } from 'drizzle-orm';
import { createRole } from './access-helpers.js';
import {
  ADMIN_BUSINESS_ID,
  cleanup,
  createAgent,
  createServer as createApiServer,
  createTestAccount,
  expectProblem,
  infraReady,
  loginCookie,
  request,
  roleIds,
  setAgentMember,
  startApp,
  type TestApp,
  unique,
} from './helpers.js';
import { listen } from './server.js';

const ready = await infraReady;

describe.skipIf(!ready)('openui tools', () => {
  let app: TestApp;
  let cookie: string;
  let upstreamUrl: string;
  let mcpUrl: string;
  const mcpHandler = createMcpHandler(() => {
    const server = new McpServer({ name: 'openui-fixture', version: '1.0.0' });
    server.registerTool('structured', { description: 'has structuredContent' }, () => ({
      content: [{ type: 'text', text: '{"from":"text"}' }],
      structuredContent: { from: 'structured' },
    }));
    server.registerTool('chunked', { description: 'text split across blocks' }, () => ({
      content: [
        { type: 'text', text: '{"rows":' },
        { type: 'text', text: '[1]}' },
      ],
    }));
    server.registerTool('plain', { description: 'plain text' }, () => ({
      content: [{ type: 'text', text: 'just text' }],
    }));
    server.registerTool('fails', { description: 'upstream error' }, () => ({
      isError: true,
      content: [
        { type: 'text', text: 'boom' },
        { type: 'text', text: 'detail' },
      ],
    }));
    return server;
  });
  const mcpHttp = createServer((request, response) => {
    void toNodeHandler(mcpHandler)(
      {
        headers: request.headers,
        ...(request.method !== undefined ? { method: request.method } : {}),
        ...(request.url !== undefined ? { url: request.url } : {}),
        [Symbol.asyncIterator]: () => request[Symbol.asyncIterator](),
      },
      response,
    );
  });
  const upstream = createServer((request, response) => {
    const url = request.url?.split('?')[0];
    if (url === '/users/1') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ id: 1, name: 'Fixture user' }));
      return;
    }
    if (url === '/invoices') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify([{ id: 'inv_1', total: 42 }]));
      return;
    }
    response.writeHead(404).end();
  });
  const agentSlugs: string[] = [];
  const serverNames: string[] = [];
  const conversationIds: string[] = [];
  const policyIds: string[] = [];

  beforeAll(async () => {
    app = await startApp({ APPROVAL_WAIT_MS: '0' });
    cookie = await loginCookie(app);
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    await new Promise<void>((resolve) => mcpHttp.listen(0, '127.0.0.1', resolve));
    mcpUrl = `http://127.0.0.1:${(mcpHttp.address() as AddressInfo).port}/mcp`;
  });

  afterAll(async () => {
    for (const policyId of policyIds) {
      await request(app, {
        method: 'DELETE',
        url: `/api/security/tool-policies/${policyId}`,
        headers: auth(),
      });
    }
    await cleanup(app, { agentSlugs, serverNames });
    if (conversationIds.length > 0) {
      await app.client.unsafe('delete from audit_log where target = any($1::text[])', [
        app.client.array(conversationIds, 'TEXT'),
      ]);
    }
    await app.close();
    await mcpHandler.close();
    await new Promise<void>((resolve, reject) =>
      mcpHttp.close((error) => (error ? reject(error) : resolve())),
    );
    await new Promise<void>((resolve, reject) =>
      upstream.close((error) => (error ? reject(error) : resolve())),
    );
  });

  const auth = () => ({ cookie });

  const appendUiMessage = async (
    conversationId: string,
    options: {
      role?: 'assistant' | 'user';
      uiFormat?: 'markdown' | 'openui';
      text?: string;
      parentToolUseId?: string;
    } = {},
  ): Promise<string> => {
    const message = await repo.chat.appendMessage(app.db, {
      id: newId('message'),
      conversationId,
      role: options.role ?? 'assistant',
      content: {
        type: 'text',
        text: options.text ?? '界面\n\n```openui-lang\nroot = Card([])\n```',
        ...(options.parentToolUseId === undefined
          ? {}
          : { parentToolUseId: options.parentToolUseId }),
      },
    });
    await app.client.unsafe('update messages set ui_format = $2 where id = $1', [
      message.id,
      options.uiFormat ?? 'openui',
    ]);
    return message.id;
  };

  const seedAgent = async () => {
    const server = await createApiServer(app, cookie, {
      name: unique('oui-tool-srv'),
      baseUrl: upstreamUrl,
      track: serverNames,
    });
    for (const tool of [
      {
        name: 'get-user',
        method: 'GET',
        pathTemplate: '/users/{id}',
        inputSchema: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] },
      },
      {
        name: 'list-invoices',
        method: 'GET',
        pathTemplate: '/invoices',
        inputSchema: { type: 'object', properties: {} },
        approvalMode: 'ask',
      },
    ]) {
      const res = await request(app, {
        method: 'POST',
        url: `/api/servers/${server.id}/tools`,
        headers: auth(),
        payload: { ...tool, description: `${tool.name} fixture`, paramsIn: 'query' },
      });
      expect(res.statusCode, res.body).toBe(201);
    }

    const agent = (
      await createAgent(app, cookie, {
        slug: unique('oui-tool-agent'),
        serverIds: [server.id],
        track: agentSlugs,
      })
    ).json<Agent>();
    const conversationId = newId('conversation');
    await repo.chat.createConversation(app.db, {
      id: conversationId,
      agentId: agent.id,
      title: 'tool bridge',
      subject: { kind: 'user', businessId: ADMIN_BUSINESS_ID },
    });
    conversationIds.push(conversationId);
    const messageId = await appendUiMessage(conversationId);
    return { server, agent, conversationId, messageId };
  };

  const callTool = (conversationId: string, toolName: string, body: Record<string, unknown> = {}) =>
    request(app, {
      method: 'POST',
      url: `/api/chat/${conversationId}/openui/tools/${toolName}`,
      headers: auth(),
      payload: { args: {}, blockKey: 's0', ...body },
    });

  it('requires auth', async () => {
    const { conversationId, messageId } = await seedAgent();
    const res = await request(app, {
      method: 'POST',
      url: `/api/chat/${conversationId}/openui/tools/${encodeURIComponent('mcp__x__y')}`,
      payload: { args: {}, messageId, blockKey: 's0' },
    });
    expectProblem(res, 'UNAUTHORIZED');
  });

  it('returns NOT_FOUND for an unknown conversation', async () => {
    const { messageId } = await seedAgent();
    expectProblem(
      await callTool('conv_missing', 'mcp__x__y', { messageId }),
      'NOT_FOUND',
      'conversation',
    );
  });

  it('rejects a message from another conversation', async () => {
    const first = await seedAgent();
    const second = await seedAgent();
    expectProblem(
      await callTool(first.conversationId, 'mcp__x__y', { messageId: second.messageId }),
      'NOT_FOUND',
    );
  });

  it.each([
    ['a user message', { role: 'user' }, 'INVALID_INPUT'],
    ['a markdown assistant message', { uiFormat: 'markdown' }, 'INVALID_INPUT'],
    ['a sub-agent assistant message', { parentToolUseId: 'toolu_parent' }, 'FORBIDDEN'],
    ['an assistant message without any UI segment', { text: '纯文本回答' }, 'INVALID_INPUT'],
  ] as const)('rejects %s as an action source', async (_label, options, code) => {
    const { conversationId, server } = await seedAgent();
    const messageId = await appendUiMessage(conversationId, options);
    expectProblem(
      await callTool(conversationId, `mcp__${server.name}__get-user`, {
        messageId,
        args: { id: 1 },
      }),
      code,
    );
  });

  it('rejects a blockKey that does not exist in the message', async () => {
    const { conversationId, messageId, server } = await seedAgent();
    const res = await callTool(conversationId, `mcp__${server.name}__get-user`, {
      messageId,
      blockKey: 's1',
      args: { id: 1 },
    });
    expectProblem(res, 'INVALID_INPUT');
    expect(res.json<{ message: string }>().message).toContain('s1');
  });

  it('rejects a tool that is not in the agent catalog', async () => {
    const { conversationId, messageId } = await seedAgent();
    expectProblem(await callTool(conversationId, 'mcp__missing__nope', { messageId }), 'FORBIDDEN');
  });

  it('rejects a knowledge server named by a malicious action instead of fetching it as http', async () => {
    const { agent, conversationId, messageId } = await seedAgent();
    const name = unique('oui-kb');
    const serverId = newId('server');
    await app.client.unsafe(
      `insert into servers (id, name, kind, config)
       values ($1, $2, 'knowledge', '{"knowledgeBaseId":"kb-test"}'::jsonb)`,
      [serverId, name],
    );
    serverNames.push(name);
    await app.client.unsafe('insert into agent_servers (agent_id, server_id) values ($1, $2)', [
      agent.id,
      serverId,
    ]);

    expectProblem(
      await callTool(conversationId, `mcp__${name}__search`, { messageId }),
      'FORBIDDEN',
    );
  });

  it('rejects a disabled tool', async () => {
    const { conversationId, messageId, server } = await seedAgent();
    await app.client.unsafe('update api_tools set enabled = false where server_id = $1', [
      server.id,
    ]);
    expectProblem(
      await callTool(conversationId, `mcp__${server.name}__get-user`, { messageId }),
      'FORBIDDEN',
    );
  });

  it('rejects args that do not match the tool inputSchema', async () => {
    const { conversationId, messageId, server } = await seedAgent();
    expectProblem(
      await callTool(conversationId, `mcp__${server.name}__get-user`, {
        messageId,
        args: { id: 'not-a-number' },
      }),
      'INVALID_INPUT',
    );
  });

  it('returns INVALID_INPUT instead of 500 when the tool inputSchema is invalid', async () => {
    const { conversationId, messageId, server } = await seedAgent();
    await app.client.unsafe(
      `update api_tools set input_schema = '{"type":"object","properties":{"id":{"type":"nonsense"}}}'::jsonb
       where server_id = $1 and name = 'get-user'`,
      [server.id],
    );
    const res = await callTool(conversationId, `mcp__${server.name}__get-user`, {
      messageId,
      args: { id: 1 },
    });
    expectProblem(res, 'INVALID_INPUT');
    expect(res.json<{ message: string }>().message).toContain('JSON Schema');
  });

  it('calls an enabled generated tool and returns its data', async () => {
    const { conversationId, messageId, server } = await seedAgent();
    const res = await callTool(conversationId, `mcp__${server.name}__get-user`, {
      messageId,
      args: { id: 1 },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', data: { id: 1, name: 'Fixture user' } });

    const audit = await app.client.unsafe<{ status: string }[]>(
      "select status from audit_log where action = 'openui.tool.called' and target = $1 order by created_at desc limit 1",
      [conversationId],
    );
    expect(audit[0]?.status).toBe('ok');
  });

  it('returns 202 approval_required, then runs after the approval route is used', async () => {
    const { conversationId, messageId, server } = await seedAgent();
    const toolName = `mcp__${server.name}__list-invoices`;

    const first = await callTool(conversationId, toolName, { messageId });
    expect(first.statusCode, first.body).toBe(202);
    const pending = first.json<{ status: string; approvalId: string }>();
    expect(pending.status).toBe('approval_required');
    expect(pending.approvalId.startsWith('apr_')).toBe(true);

    const second = await callTool(conversationId, toolName, { messageId });
    expect(second.json<{ approvalId: string }>().approvalId).toBe(pending.approvalId);

    const approve = await request(app, {
      method: 'POST',
      url: `/api/chat/${conversationId}/openui/approvals/${pending.approvalId}/approve`,
      headers: auth(),
    });
    expect(approve.statusCode, approve.body).toBe(200);
    const approved = approve.json<{ approvedAt: string | null; expiresAt: string | null }>();
    expect(approved.approvedAt).toEqual(expect.any(String));
    expect(approved.expiresAt).toEqual(expect.any(String));
    expect(Date.parse(approved.expiresAt ?? '') - Date.parse(approved.approvedAt ?? '')).toBe(
      8 * 60 * 60 * 1000,
    );

    const approvalRow = await app.client.unsafe<{ approved_by_business_id: string | null }[]>(
      'select approved_by_business_id from approval_requests where id = $1',
      [pending.approvalId],
    );
    expect(approvalRow[0]?.approved_by_business_id).toBe(ADMIN_BUSINESS_ID);

    const retry = await callTool(conversationId, toolName, { messageId });
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.json()).toEqual({ status: 'ok', data: [{ id: 'inv_1', total: 42 }] });
  });

  it('does not extend an already valid approval when the request is repeated', async () => {
    const { conversationId, messageId, server } = await seedAgent();
    const toolName = `mcp__${server.name}__list-invoices`;
    const pending = (await callTool(conversationId, toolName, { messageId })).json<{
      approvalId: string;
    }>();
    const approve = () =>
      request(app, {
        method: 'POST',
        url: `/api/chat/${conversationId}/openui/approvals/${pending.approvalId}/approve`,
        headers: auth(),
      });

    const first = await approve();
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json<{ expiresAt: string }>().expiresAt).toEqual(expect.any(String));
    await app.db.execute(sql`
      update approval_requests
      set approved_at = now() - interval '7 hours', authorization_expires_at = now() + interval '1 hour'
      where id = ${pending.approvalId}
    `);
    const before = await app.client.unsafe<{ approved_at: Date; authorization_expires_at: Date }[]>(
      'select approved_at, authorization_expires_at from approval_requests where id = $1',
      [pending.approvalId],
    );

    const again = await approve();
    expect(again.statusCode, again.body).toBe(200);
    const after = await app.client.unsafe<{ approved_at: Date; authorization_expires_at: Date }[]>(
      'select approved_at, authorization_expires_at from approval_requests where id = $1',
      [pending.approvalId],
    );
    expect(after[0]?.approved_at).toEqual(before[0]?.approved_at);
    expect(after[0]?.authorization_expires_at).toEqual(before[0]?.authorization_expires_at);
    const beforeRow = before[0];
    if (!beforeRow) throw new Error('expected approval row');
    expect(again.json<{ expiresAt: string }>().expiresAt).toBe(
      beforeRow.authorization_expires_at.toISOString(),
    );
    expect((await callTool(conversationId, toolName, { messageId })).statusCode).toBe(200);
  });

  it('refuses to approve an expired row until a new request resets it', async () => {
    const { conversationId, messageId, server } = await seedAgent();
    const toolName = `mcp__${server.name}__list-invoices`;

    const pending = (await callTool(conversationId, toolName, { messageId })).json<{
      approvalId: string;
    }>();
    await request(app, {
      method: 'POST',
      url: `/api/chat/${conversationId}/openui/approvals/${pending.approvalId}/approve`,
      headers: auth(),
    });
    expect((await callTool(conversationId, toolName, { messageId })).statusCode).toBe(200);

    await app.db.execute(sql`
      update approval_requests
      set authorization_expires_at = now() - interval '1 minute'
      where id = ${pending.approvalId}
    `);

    const stale = await request(app, {
      method: 'POST',
      url: `/api/chat/${conversationId}/openui/approvals/${pending.approvalId}/approve`,
      headers: auth(),
    });
    expectProblem(stale, 'CONFLICT');
    const stillExpired = await app.client.unsafe<{ authorization_expires_at: Date }[]>(
      'select authorization_expires_at from approval_requests where id = $1',
      [pending.approvalId],
    );
    expect(stillExpired[0]?.authorization_expires_at.getTime()).toBeLessThan(Date.now());

    const again = await callTool(conversationId, toolName, { messageId });
    expect(again.statusCode, again.body).toBe(202);
    expect(again.json<{ status: string }>().status).toBe('approval_required');

    const reRequested = (await callTool(conversationId, toolName, { messageId })).json<{
      approvalId: string;
      status: string;
    }>();
    expect(reRequested.status).toBe('approval_required');
    expect(reRequested.approvalId).toBe(pending.approvalId);

    const reapproved = await request(app, {
      method: 'POST',
      url: `/api/chat/${conversationId}/openui/approvals/${reRequested.approvalId}/approve`,
      headers: auth(),
    });
    expect(reapproved.statusCode, reapproved.body).toBe(200);
    expect(Date.parse(reapproved.json<{ expiresAt: string }>().expiresAt)).toBeGreaterThan(
      Date.now(),
    );
    expect((await callTool(conversationId, toolName, { messageId })).statusCode).toBe(200);
  });

  it('does not treat a null expiry as a permanent approval', async () => {
    const { conversationId, messageId, server } = await seedAgent();
    const toolName = `mcp__${server.name}__list-invoices`;
    const pending = (await callTool(conversationId, toolName, { messageId })).json<{
      approvalId: string;
    }>();
    await app.db.execute(sql`
      update approval_requests
      set approved_at = now(), authorization_expires_at = null
      where id = ${pending.approvalId}
    `);

    const again = await callTool(conversationId, toolName, { messageId });
    expect(again.statusCode, again.body).toBe(202);
    expect(again.json<{ status: string }>().status).toBe('approval_required');

    const row = await app.client.unsafe<
      { approved_at: Date | null; authorization_expires_at: Date | null }[]
    >('select approved_at, authorization_expires_at from approval_requests where id = $1', [
      pending.approvalId,
    ]);
    expect(row[0]?.approved_at).toBeNull();
    expect(row[0]?.authorization_expires_at).toBeNull();
  });

  it('rejects an unknown or cross-conversation approval id', async () => {
    const first = await seedAgent();
    const otherConversation = newId('conversation');
    await repo.chat.createConversation(app.db, {
      id: otherConversation,
      agentId: first.agent.id,
      title: 'other',
      subject: { kind: 'user', businessId: ADMIN_BUSINESS_ID },
    });
    conversationIds.push(otherConversation);

    const pending = (
      await callTool(first.conversationId, `mcp__${first.server.name}__list-invoices`, {
        messageId: first.messageId,
      })
    ).json<{ approvalId: string }>();

    for (const [conversationId, approvalId] of [
      [otherConversation, pending.approvalId],
      [first.conversationId, 'apr_missing'],
    ] as const) {
      expectProblem(
        await request(app, {
          method: 'POST',
          url: `/api/chat/${conversationId}/openui/approvals/${approvalId}/approve`,
          headers: auth(),
        }),
        'NOT_FOUND',
        'approval',
      );
    }
  });

  it('keeps approvals scoped to one conversation', async () => {
    const shared = await seedAgent();
    const otherConversation = newId('conversation');
    await repo.chat.createConversation(app.db, {
      id: otherConversation,
      agentId: shared.agent.id,
      title: 'tool bridge other',
      subject: { kind: 'user', businessId: ADMIN_BUSINESS_ID },
    });
    conversationIds.push(otherConversation);
    const otherMessageId = await appendUiMessage(otherConversation);

    const toolName = `mcp__${shared.server.name}__list-invoices`;
    const pending = (
      await callTool(shared.conversationId, toolName, { messageId: shared.messageId })
    ).json<{ approvalId: string }>();
    await repo.openui.approveOpenUiApproval(app.db, shared.conversationId, pending.approvalId);

    const secondCall = await callTool(otherConversation, toolName, {
      messageId: otherMessageId,
    });
    expect(secondCall.statusCode, secondCall.body).toBe(202);
  });

  it('refuses to approve an approval from another conversation', async () => {
    const first = await seedAgent();
    const second = await seedAgent();
    const pending = (
      await callTool(first.conversationId, `mcp__${first.server.name}__list-invoices`, {
        messageId: first.messageId,
      })
    ).json<{ approvalId: string }>();

    const cross = await repo.openui.approveOpenUiApproval(
      app.db,
      second.conversationId,
      pending.approvalId,
    );
    expect(cross).toBeNull();
  });

  it('rechecks agents.use on every tool call after membership revocation', async () => {
    const { agent, server } = await seedAgent();
    const viewer = await createTestAccount(app, cookie, { systemKeys: ['user'] });
    await setAgentMember(app, cookie, agent.id, viewer.businessId, {
      canUse: true,
      canMaintain: false,
    });

    const conversationId = newId('conversation');
    await repo.chat.createConversation(app.db, {
      id: conversationId,
      agentId: agent.id,
      title: 'revoked history',
      subject: { kind: 'user', businessId: viewer.businessId },
    });
    conversationIds.push(conversationId);
    const messageId = await appendUiMessage(conversationId);
    const call = () =>
      request(app, {
        method: 'POST',
        url: `/api/chat/${conversationId}/openui/tools/mcp__${server.name}__get-user`,
        headers: { cookie: viewer.cookie },
        payload: { args: { id: 1 }, messageId, blockKey: 's0' },
      });

    const allowed = await call();
    expect(allowed.statusCode, allowed.body).toBe(200);

    const removed = await request(app, {
      method: 'DELETE',
      url: `/api/agents/${agent.id}/members/${encodeURIComponent(viewer.businessId)}`,
      headers: auth(),
    });
    expect(removed.statusCode, removed.body).toBe(204);
    expect(removed.body).toBe('');

    expectProblem(await call(), 'NOT_FOUND');
  });

  it('requires runs.approve and the owner scope for the approval entry', async () => {
    const { agent, server } = await seedAgent();
    const approverRole = await createRole(app, cookie, unique('openui-approver'), [
      { permissionId: 'conversations.update', scope: 'own_data' },
      { permissionId: 'agents.use', scope: 'authorized_agents' },
    ]);
    const approver = await createTestAccount(app, cookie, { systemKeys: ['user'] });
    const assign = await request(app, {
      method: 'PUT',
      url: `/api/accounts/${encodeURIComponent(approver.businessId)}/roles`,
      headers: auth(),
      payload: { roleIds: [approverRole.id] },
    });
    expect(assign.statusCode, assign.body).toBe(200);
    await setAgentMember(app, cookie, agent.id, approver.businessId, {
      canUse: true,
      canMaintain: false,
    });

    const conversationId = newId('conversation');
    await repo.chat.createConversation(app.db, {
      id: conversationId,
      agentId: agent.id,
      title: 'approval permission',
      subject: { kind: 'user', businessId: approver.businessId },
    });
    conversationIds.push(conversationId);
    const messageId = await appendUiMessage(conversationId);
    const pending = await request(app, {
      method: 'POST',
      url: `/api/chat/${conversationId}/openui/tools/mcp__${server.name}__list-invoices`,
      headers: { cookie: approver.cookie },
      payload: { args: {}, messageId, blockKey: 's0' },
    });
    expect(pending.statusCode, pending.body).toBe(202);
    const approvalId = pending.json<{ approvalId: string }>().approvalId;
    const approveAs = (approvalCookie: string) =>
      request(app, {
        method: 'POST',
        url: `/api/chat/${conversationId}/openui/approvals/${approvalId}/approve`,
        headers: { cookie: approvalCookie },
      });

    expectProblem(await approveAs(approver.cookie), 'FORBIDDEN');

    const outsider = await createTestAccount(app, cookie, { systemKeys: ['user'] });
    expectProblem(await approveAs(outsider.cookie), 'NOT_FOUND');

    const restore = await request(app, {
      method: 'PUT',
      url: `/api/accounts/${encodeURIComponent(approver.businessId)}/roles`,
      headers: auth(),
      payload: { roleIds: [approverRole.id, (await roleIds(app, cookie, ['user']))[0]] },
    });
    expect(restore.statusCode, restore.body).toBe(200);
    const approved = await approveAs(approver.cookie);
    expect(approved.statusCode, approved.body).toBe(200);
  });

  it('calls tools on an http MCP server using the cached catalog', async () => {
    const name = unique('oui-http');
    serverNames.push(name);
    const created = await request(app, {
      method: 'POST',
      url: '/api/servers',
      headers: auth(),
      payload: { name, kind: 'generated', baseUrl: upstreamUrl },
    });
    const generatedId = created.json<{ id: string }>().id;
    await request(app, {
      method: 'POST',
      url: `/api/servers/${generatedId}/tools`,
      headers: auth(),
      payload: {
        name: 'get-user',
        description: 'fixture',
        method: 'GET',
        pathTemplate: '/users/{id}',
        inputSchema: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] },
        paramsIn: 'query',
      },
    });
    const tokenRow = await app.client.unsafe<{ token: string }[]>(
      "select config->>'mcpToken' as token from servers where id = $1",
      [generatedId],
    );
    const token = tokenRow[0]?.token ?? '';

    // 平台 MCP 端点要求真实端口；app.request 承载不了 StreamableHTTP 会话。
    const mcpServer = await listen(app);
    const httpName = unique('oui-http-client');
    serverNames.push(httpName);
    const httpServer = await request(app, {
      method: 'POST',
      url: '/api/servers',
      headers: auth(),
      payload: {
        name: httpName,
        kind: 'http',
        url: `${mcpServer.url}/mcp/${generatedId}`,
        headers: { authorization: `Bearer ${token}` },
      },
    });
    expect(httpServer.statusCode, httpServer.body).toBe(201);

    const tested = await request(app, {
      method: 'POST',
      url: `/api/servers/${httpServer.json<{ id: string }>().id}/test`,
      headers: auth(),
    });
    expect(tested.statusCode, tested.body).toBe(200);

    const agent = (
      await createAgent(app, cookie, {
        slug: unique('oui-http-agent'),
        serverIds: [httpServer.json<{ id: string }>().id],
        track: agentSlugs,
      })
    ).json<Agent>();
    const conversationId = newId('conversation');
    await repo.chat.createConversation(app.db, {
      id: conversationId,
      agentId: agent.id,
      title: 'http bridge',
      subject: { kind: 'user', businessId: ADMIN_BUSINESS_ID },
    });
    conversationIds.push(conversationId);
    const messageId = await appendUiMessage(conversationId);

    const res = await callTool(conversationId, `mcp__${httpName}__get-user`, {
      messageId,
      args: { id: 1 },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', data: { id: 1, name: 'Fixture user' } });
    await mcpServer.close();
  });

  const seedHttpServer = async (): Promise<{
    agent: Agent;
    server: Server;
    conversationId: string;
    messageId: string;
  }> => {
    const name = unique('oui-mcp');
    const created = await request(app, {
      method: 'POST',
      url: '/api/servers',
      headers: auth(),
      payload: { name, kind: 'http', url: mcpUrl },
    });
    expect(created.statusCode, created.body).toBe(201);
    const server = created.json<Server>();
    serverNames.push(server.name);
    const tested = await request(app, {
      method: 'POST',
      url: `/api/servers/${server.id}/test`,
      headers: auth(),
    });
    expect(tested.statusCode, tested.body).toBe(200);
    expect(tested.json<{ ok: boolean }>().ok).toBe(true);

    const agent = (
      await createAgent(app, cookie, {
        slug: unique('oui-mcp-agent'),
        serverIds: [server.id],
        track: agentSlugs,
      })
    ).json<Agent>();
    const conversationId = newId('conversation');
    await repo.chat.createConversation(app.db, {
      id: conversationId,
      agentId: agent.id,
      title: 'mcp bridge',
      subject: { kind: 'user', businessId: ADMIN_BUSINESS_ID },
    });
    conversationIds.push(conversationId);
    const messageId = await appendUiMessage(conversationId);
    return { agent, server, conversationId, messageId };
  };

  it('prefers structuredContent over the text JSON', async () => {
    const { server, conversationId, messageId } = await seedHttpServer();
    const res = await callTool(conversationId, `mcp__${server.name}__structured`, { messageId });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', data: { from: 'structured' } });
  });

  it('joins every text block before parsing JSON', async () => {
    const { server, conversationId, messageId } = await seedHttpServer();
    const res = await callTool(conversationId, `mcp__${server.name}__chunked`, { messageId });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', data: { rows: [1] } });

    const plain = await callTool(conversationId, `mcp__${server.name}__plain`, { messageId });
    expect(plain.json()).toEqual({ status: 'ok', data: 'just text' });
  });

  it('returns an error result instead of data when the upstream reports isError', async () => {
    const { server, conversationId, messageId } = await seedHttpServer();
    const res = await callTool(conversationId, `mcp__${server.name}__fails`, { messageId });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ status: 'error', error: 'boom\ndetail' });

    const audit = await app.client.unsafe<{ status: string }[]>(
      "select status from audit_log where action = 'openui.tool.called' and target = $1 order by created_at desc limit 1",
      [conversationId],
    );
    expect(audit[0]?.status).toBe('error');
  });

  it('enforces dynamic tool approval policies on generated and http tools', async () => {
    const { agent, server, conversationId, messageId } = await seedAgent();
    const askPolicy = await request(app, {
      method: 'POST',
      url: '/api/security/tool-policies',
      headers: auth(),
      payload: {
        agentId: agent.id,
        serverId: server.id,
        httpMethod: 'GET',
        pathTemplate: '/users/{id}',
        approvalMode: 'ask',
      },
    });
    expect(askPolicy.statusCode, askPolicy.body).toBe(201);
    const askPolicyId = askPolicy.json<{ id: string }>().id;
    policyIds.push(askPolicyId);

    const toolName = `mcp__${server.name}__get-user`;
    const askRes = await callTool(conversationId, toolName, { messageId, args: { id: 1 } });
    expect(askRes.statusCode, askRes.body).toBe(202);
    const approvalId = askRes.json<{ approvalId: string }>().approvalId;

    const approved = await request(app, {
      method: 'POST',
      url: `/api/chat/${conversationId}/openui/approvals/${approvalId}/approve`,
      headers: auth(),
    });
    expect(approved.statusCode, approved.body).toBe(200);
    const afterApprove = await callTool(conversationId, toolName, { messageId, args: { id: 1 } });
    expect(afterApprove.statusCode, afterApprove.body).toBe(200);

    const denyPolicy = await request(app, {
      method: 'POST',
      url: '/api/security/tool-policies',
      headers: auth(),
      payload: {
        agentId: agent.id,
        serverId: server.id,
        approvalMode: 'deny',
      },
    });
    expect(denyPolicy.statusCode, denyPolicy.body).toBe(201);
    const denyPolicyId = denyPolicy.json<{ id: string }>().id;
    policyIds.push(denyPolicyId);

    expectProblem(
      await callTool(conversationId, toolName, { messageId, args: { id: 1 } }),
      'FORBIDDEN',
    );
    const deniedAudit = await app.client.unsafe<{ detail: Record<string, string> | null }[]>(
      "select detail from audit_log where action = 'openui.tool.denied' and target = $1 order by created_at desc limit 1",
      [conversationId],
    );
    expect(JSON.parse(deniedAudit[0]?.detail?.matchedRuleIds ?? '[]')).toContain(denyPolicyId);

    const http = await seedHttpServer();
    const httpDeny = await request(app, {
      method: 'POST',
      url: '/api/security/tool-policies',
      headers: auth(),
      payload: {
        agentId: http.agent.id,
        approvalMode: 'deny',
      },
    });
    expect(httpDeny.statusCode, httpDeny.body).toBe(201);
    policyIds.push(httpDeny.json<{ id: string }>().id);
    expectProblem(
      await callTool(http.conversationId, `mcp__${http.server.name}__structured`, {
        messageId: http.messageId,
      }),
      'FORBIDDEN',
    );
  });

  it('resolves and executes tools from the run definition snapshot after live drift and unbinding', async () => {
    const { agent, server, conversationId } = await seedAgent();
    const snapshot = await repo.agentDefinitions.loadLiveDefinition(app.db, agent.id);
    expect(snapshot).not.toBeNull();
    if (!snapshot) throw new Error('expected live definition snapshot');
    const runId = newId('run');
    await repo.chat.createRun(app.db, {
      id: runId,
      conversationId,
      agentId: agent.id,
      subject: { kind: 'user', businessId: ADMIN_BUSINESS_ID },
      definitionSnapshot: snapshot,
    });
    const message = await repo.chat.appendMessage(app.db, {
      id: newId('message'),
      conversationId,
      role: 'assistant',
      runId,
      content: { type: 'text', text: '界面\n\n```openui-lang\nroot = Card([])\n```' },
    });
    await app.client.unsafe('update messages set ui_format = $2 where id = $1', [
      message.id,
      'openui',
    ]);
    await app.client.unsafe(
      `update api_tools set enabled = false, method = 'POST', path_template = '/drifted/{id}'
       where server_id = $1 and name = 'get-user'`,
      [server.id],
    );
    await app.client.unsafe('delete from agent_servers where agent_id = $1 and server_id = $2', [
      agent.id,
      server.id,
    ]);

    const res = await callTool(conversationId, `mcp__${server.name}__get-user`, {
      messageId: message.id,
      args: { id: 1 },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', data: { id: 1, name: 'Fixture user' } });
  });

  it('resolves tools from the ancestor run snapshot for forked OpenUI messages', async () => {
    const { agent, server } = await seedAgent();
    const snapshot = await repo.agentDefinitions.loadLiveDefinition(app.db, agent.id);
    expect(snapshot).not.toBeNull();
    if (!snapshot) throw new Error('expected live definition snapshot');

    const parentConversationId = newId('conversation');
    await repo.chat.createConversation(app.db, {
      id: parentConversationId,
      agentId: agent.id,
      title: 'fork parent',
      subject: { kind: 'user', businessId: ADMIN_BUSINESS_ID },
    });
    conversationIds.push(parentConversationId);
    await app.client.unsafe('update conversations set sdk_session_id = $2 where id = $1', [
      parentConversationId,
      'sdk_sess_parent',
    ]);

    const runId = newId('run');
    await repo.chat.createRun(app.db, {
      id: runId,
      conversationId: parentConversationId,
      agentId: agent.id,
      subject: { kind: 'user', businessId: ADMIN_BUSINESS_ID },
      definitionSnapshot: snapshot,
    });
    const sourceUuid = 'sdk_msg_openui_fork_source';
    const parentMessage = await repo.chat.appendMessage(app.db, {
      id: newId('message'),
      conversationId: parentConversationId,
      role: 'assistant',
      runId,
      sdkMessageUuid: sourceUuid,
      content: { type: 'text', text: '界面\n\n```openui-lang\nroot = Card([])\n```' },
    });
    await app.client.unsafe('update messages set ui_format = $2 where id = $1', [
      parentMessage.id,
      'openui',
    ]);

    const firstForkId = newId('conversation');
    const firstFork = await repo.chat.branchConversation(app.db, {
      id: firstForkId,
      conversationId: parentConversationId,
      fromMessageId: parentMessage.id,
      subject: { kind: 'user', businessId: ADMIN_BUSINESS_ID },
    });
    expect(firstFork).not.toBeNull();
    conversationIds.push(firstForkId);
    const firstForkMessageId = firstFork?.messageIds[parentMessage.id];
    expect(firstForkMessageId).toEqual(expect.any(String));
    if (!firstForkMessageId) throw new Error('expected first fork message id');

    const nestedForkId = newId('conversation');
    const nestedFork = await repo.chat.branchConversation(app.db, {
      id: nestedForkId,
      conversationId: firstForkId,
      fromMessageId: firstForkMessageId,
      subject: { kind: 'user', businessId: ADMIN_BUSINESS_ID },
    });
    expect(nestedFork).not.toBeNull();
    conversationIds.push(nestedForkId);
    const nestedForkMessageId = nestedFork?.messageIds[firstForkMessageId];
    expect(nestedForkMessageId).toEqual(expect.any(String));

    await app.client.unsafe(
      `update api_tools set enabled = false, method = 'POST', path_template = '/drifted/{id}'
       where server_id = $1 and name = 'get-user'`,
      [server.id],
    );
    await app.client.unsafe('delete from agent_servers where agent_id = $1 and server_id = $2', [
      agent.id,
      server.id,
    ]);

    const res = await callTool(nestedForkId, `mcp__${server.name}__get-user`, {
      messageId: nestedForkMessageId,
      args: { id: 1 },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', data: { id: 1, name: 'Fixture user' } });
  });
});
