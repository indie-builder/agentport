import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

import { newId, schema } from '@agentport/db';
import {
  type ApiTokenCreateResult,
  externalRunAcceptedSchema,
  type ExternalRunStatus,
  problemSchema,
  type WebhookDelivery,
  type WebhookEndpoint,
  type WebhookEndpointCreateResult,
} from '@agentport/shared';

import { getQueue } from '../src/queue/producer.js';
import { startSuite, T, type TestSuite } from './helpers.js';

const ready = (await T.ready) && (await T.idle);

function signWebhook(secret: string, timestamp: string, rawBody: string) {
  const mac = new Bun.CryptoHasher('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return `sha256=${mac}`;
}

describe.skipIf(!ready)('integrations webhooks, external runs & output share dedup', () => {
  let s: TestSuite;
  const endpointIds: string[] = [];
  const tokenIds: string[] = [];

  beforeAll(async () => {
    s = await startSuite();
  });

  afterAll(async () => {
    await T.rmJobs(getQueue(), s.tr.runs);
    if (endpointIds.length > 0) {
      const arr = s.app.client.array(endpointIds, 'TEXT');
      await s.sql('delete from webhook_deliveries where endpoint_id = any($1::text[])', [arr]);
      await s.sql('delete from webhook_endpoints where id = any($1::text[])', [arr]);
      await s.sql('delete from external_request_keys where source_id = any($1::text[])', [arr]);
    }
    if (tokenIds.length > 0) {
      const arr = s.app.client.array(tokenIds, 'TEXT');
      await s.sql('delete from external_request_keys where source_id = any($1::text[])', [arr]);
      await s.sql('delete from api_tokens where id = any($1::text[])', [arr]);
    }
    await s.close();
  });

  it('1. PATCH /integrations/webhooks/:id edits outbound/inbound endpoints, enforces SSRF and direction rules', async () => {
    const owner = await s.account('admin');
    const other = await s.account('admin');
    const ag = await s.agent({}, owner.api);

    const outEp = await owner.api.post<WebhookEndpointCreateResult>('integrations/webhooks', {
      name: T.u('wh-out'),
      direction: 'outbound',
      url: 'https://93.184.216.34/hook-a',
      events: ['run.completed'],
    });
    endpointIds.push(outEp.id);

    const updated = await owner.api.patch<WebhookEndpoint>(`integrations/webhooks/${outEp.id}`, {
      name: 'updated-outbound',
      enabled: false,
      url: 'https://93.184.216.34/hook-b',
      events: ['run.completed', 'run.failed'],
    });
    expect(updated).toMatchObject({
      id: outEp.id,
      name: 'updated-outbound',
      enabled: false,
      url: 'https://93.184.216.34/hook-b',
      events: ['run.completed', 'run.failed'],
      direction: 'outbound',
      agentId: null,
      agentName: null,
    });

    const auditAction = await s.val<string>(
      "select action from audit_log where target = $1 and action = 'integration.webhook.updated'",
      [outEp.id],
    );
    expect(auditAction).toBe('integration.webhook.updated');

    // SSRF rejected on PATCH url
    await owner.api.prob('PATCH', `integrations/webhooks/${outEp.id}`, 'INVALID_URL', {
      url: 'http://127.0.0.1:8080/internal',
    });
    await owner.api.prob('PATCH', `integrations/webhooks/${outEp.id}`, 'INVALID_URL', {
      url: 'http://169.254.169.254/latest/meta-data',
    });

    // Empty body / empty events rejected
    await owner.api.prob('PATCH', `integrations/webhooks/${outEp.id}`, 'INVALID_INPUT', {});
    await owner.api.prob('PATCH', `integrations/webhooks/${outEp.id}`, 'INVALID_INPUT', { events: [] });

    // Cross-user isolation -> 404
    await other.api.prob('PATCH', `integrations/webhooks/${outEp.id}`, 'NOT_FOUND', { name: 'hijack' });

    // Inbound endpoint forbids url/events but allows name/enabled
    const inEp = await owner.api.post<WebhookEndpointCreateResult>('integrations/webhooks', {
      name: T.u('wh-in'),
      direction: 'inbound',
      agentId: ag.id,
    });
    endpointIds.push(inEp.id);

    await owner.api.prob('PATCH', `integrations/webhooks/${inEp.id}`, 'INVALID_INPUT', {
      url: 'https://93.184.216.34/nope',
    });
    await owner.api.prob('PATCH', `integrations/webhooks/${inEp.id}`, 'INVALID_INPUT', {
      events: ['run.completed'],
    });

    const inUpdated = await owner.api.patch<WebhookEndpoint>(`integrations/webhooks/${inEp.id}`, {
      name: 'inbound-renamed',
      enabled: false,
    });
    expect(inUpdated).toMatchObject({
      id: inEp.id,
      name: 'inbound-renamed',
      enabled: false,
      direction: 'inbound',
      agentId: ag.id,
      agentName: ag.name,
      url: null,
      events: [],
    });
  });

  it('2. GET /integrations/webhooks/:id/deliveries paginates & filters, POST redeliver resets and isolates', async () => {
    const owner = await s.account('admin');
    const other = await s.account('admin');
    const ag = await s.agent({}, owner.api);

    const outEp = await owner.api.post<WebhookEndpointCreateResult>('integrations/webhooks', {
      name: T.u('wh-deliv'),
      direction: 'outbound',
      url: 'https://93.184.216.34/deliveries',
      events: ['run.completed', 'run.failed'],
    });
    const inEp = await owner.api.post<WebhookEndpointCreateResult>('integrations/webhooks', {
      name: T.u('wh-in-deliv'),
      direction: 'inbound',
      agentId: ag.id,
    });
    endpointIds.push(outEp.id, inEp.id);

    const t0 = Date.now() - 10_000;
    const d1 = newId('webhookDelivery');
    const d2 = newId('webhookDelivery');
    const d3 = newId('webhookDelivery');
    const d4 = newId('webhookDelivery');
    await s.app.db.insert(schema.webhookDeliveries).values([
      {
        id: d1,
        endpointId: outEp.id,
        eventType: 'run.completed',
        sourceId: 'src_1',
        payload: '{}',
        status: 'succeeded',
        attempts: 1,
        nextAttemptAt: new Date(t0),
        deliveredAt: new Date(t0 + 100),
        createdAt: new Date(t0),
        updatedAt: new Date(t0 + 100),
      },
      {
        id: d2,
        endpointId: outEp.id,
        eventType: 'run.failed',
        sourceId: 'src_2',
        payload: '{}',
        status: 'failed',
        attempts: 5,
        lastError: 'HTTP 502',
        nextAttemptAt: new Date(t0 + 1000),
        createdAt: new Date(t0 + 1000),
        updatedAt: new Date(t0 + 1000),
      },
      {
        id: d3,
        endpointId: outEp.id,
        eventType: 'run.failed',
        sourceId: 'src_3',
        payload: '{}',
        status: 'failed',
        attempts: 3,
        lastError: 'timeout',
        nextAttemptAt: new Date(t0 + 2000),
        createdAt: new Date(t0 + 2000),
        updatedAt: new Date(t0 + 2000),
      },
      {
        id: d4,
        endpointId: outEp.id,
        eventType: 'run.completed',
        sourceId: 'src_4',
        payload: '{}',
        status: 'delivering',
        attempts: 1,
        nextAttemptAt: new Date(t0 + 3000),
        createdAt: new Date(t0 + 3000),
        updatedAt: new Date(t0 + 3000),
      },
    ]);

    // Cursor pagination (createdAt DESC, id DESC)
    const p1 = await owner.api.get<{ items: WebhookDelivery[]; nextCursor: string | null }>(
      `integrations/webhooks/${outEp.id}/deliveries?limit=2`,
    );
    expect(p1.items.map((x) => x.id)).toEqual([d4, d3]);
    expect(p1.nextCursor).toBe(d3);

    const p2 = await owner.api.get<{ items: WebhookDelivery[]; nextCursor: string | null }>(
      `integrations/webhooks/${outEp.id}/deliveries?limit=2&cursor=${encodeURIComponent(p1.nextCursor!)}`,
    );
    expect(p2.items.map((x) => x.id)).toEqual([d2, d1]);
    expect(p2.nextCursor).toBeNull();

    // Filter by status
    const failedPage = await owner.api.get<{ items: WebhookDelivery[]; nextCursor: string | null }>(
      `integrations/webhooks/${outEp.id}/deliveries?status=failed`,
    );
    expect(failedPage.items.map((x) => x.id)).toEqual([d3, d2]);

    // Invalid cursor or mismatched status filter cursor -> 400 INVALID_INPUT (/cursor)
    const badCursorProb = await owner.api.prob(
      'GET',
      `integrations/webhooks/${outEp.id}/deliveries?cursor=bad_cursor_id`,
      'INVALID_INPUT',
    );
    expect(badCursorProb.path).toBe('/cursor');
    await owner.api.prob(
      'GET',
      `integrations/webhooks/${outEp.id}/deliveries?status=failed&cursor=${encodeURIComponent(d1)}`,
      'INVALID_INPUT',
    );
    await other.api.prob('GET', `integrations/webhooks/${outEp.id}/deliveries`, 'NOT_FOUND');

    // Redeliver failed delivery resets state & writes audit
    const redelivered = await owner.api.post<WebhookDelivery>(
      `integrations/webhooks/${outEp.id}/deliveries/${d2}/redeliver`,
      undefined,
      200,
    );
    expect(redelivered).toMatchObject({
      id: d2,
      endpointId: outEp.id,
      status: 'pending',
      attempts: 0,
      lastError: null,
      deliveredAt: null,
    });
    const redeliverAudit = await s.val<string>(
      "select action from audit_log where target = $1 and action = 'integration.webhook.redelivered'",
      [d2],
    );
    expect(redeliverAudit).toBe('integration.webhook.redelivered');

    // Delivering row -> 409 CONFLICT
    await owner.api.prob('POST', `integrations/webhooks/${outEp.id}/deliveries/${d4}/redeliver`, 'CONFLICT');
    // Inbound endpoint -> 409 CONFLICT
    await owner.api.prob('POST', `integrations/webhooks/${inEp.id}/deliveries/${d2}/redeliver`, 'CONFLICT');
    // Cross-user or nonexistent -> 404 NOT_FOUND
    await other.api.prob('POST', `integrations/webhooks/${outEp.id}/deliveries/${d2}/redeliver`, 'NOT_FOUND');
    await owner.api.prob('POST', `integrations/webhooks/${outEp.id}/deliveries/whd_missing/redeliver`, 'NOT_FOUND');

    // Disabled outbound endpoint -> 409 CONFLICT
    await owner.api.patch<WebhookEndpoint>(`integrations/webhooks/${outEp.id}`, { enabled: false });
    const disabledProb = await owner.api.prob(
      'POST',
      `integrations/webhooks/${outEp.id}/deliveries/${d3}/redeliver`,
      'CONFLICT',
    );
    expect(disabledProb.message).toContain('已停用');
  });

  it('3. GET /api/v1/runs/:id exposes errorKind and pendingAction accurately', async () => {
    const owner = await s.account('admin');
    const ag = await s.agent({}, owner.api);
    const srv = await s.server();
    const tok = await owner.api.post<ApiTokenCreateResult>('integrations/tokens', {
      name: T.u('v1-read-tok'),
      scopes: ['runs.read'],
    });
    tokenIds.push(tok.id);
    const v1 = s.anon.with({ authorization: `Bearer ${tok.token}` });

    // 3a. Active run with pending approval + pending question -> tool_approval prioritized
    const active = await s.run(ag.id, { biz: owner.businessId, status: 'running' });
    const future = new Date(Date.now() + 300_000);
    const past = new Date(Date.now() - 60_000);
    await s.app.db.insert(schema.approvalRequests).values([
      {
        id: newId('approval'),
        runId: active.runId,
        serverId: srv.id,
        toolName: 'tool_a',
        decisionHash: 'hash_a',
        expiresAt: future,
      },
      {
        id: newId('approval'),
        runId: active.runId,
        serverId: srv.id,
        toolName: 'tool_expired',
        decisionHash: 'hash_exp',
        expiresAt: past,
      },
    ]);
    await s.app.db.insert(schema.runQuestions).values({
      id: newId('question'),
      runId: active.runId,
      requestId: 'req_1',
      toolUseId: 'tu_1',
      questions: [
        {
          question: 'Continue?',
          header: 'Confirm',
          multiSelect: false,
          options: [
            { label: 'Yes', description: 'proceed' },
            { label: 'No', description: 'stop' },
          ],
        },
      ],
      status: 'pending',
      expiresAt: future,
    });

    const resApproval = await v1.get<ExternalRunStatus>(`v1/runs/${active.runId}`);
    expect(resApproval.errorKind).toBeNull();
    expect(resApproval.pendingAction).toEqual({ type: 'tool_approval', count: 1 });

    // 3b. Active run with only pending question
    const activeQ = await s.run(ag.id, { biz: owner.businessId, status: 'running' });
    await s.app.db.insert(schema.runQuestions).values([
      {
        id: newId('question'),
        runId: activeQ.runId,
        requestId: 'req_q1',
        toolUseId: 'tu_q1',
        questions: [
          {
            question: 'Env?',
            header: 'Env',
            multiSelect: false,
            options: [
              { label: 'Prod', description: 'prod' },
              { label: 'Dev', description: 'dev' },
            ],
          },
        ],
        status: 'pending',
        expiresAt: future,
      },
      {
        id: newId('question'),
        runId: activeQ.runId,
        requestId: 'req_q_exp',
        toolUseId: 'tu_q2',
        questions: [
          {
            question: 'Expired?',
            header: 'Exp',
            multiSelect: false,
            options: [
              { label: 'A', description: 'a' },
              { label: 'B', description: 'b' },
            ],
          },
        ],
        status: 'pending',
        expiresAt: past,
      },
    ]);

    const resQuestion = await v1.get<ExternalRunStatus>(`v1/runs/${activeQ.runId}`);
    expect(resQuestion.errorKind).toBeNull();
    expect(resQuestion.pendingAction).toEqual({ type: 'question', count: 1 });

    // 3c. Terminal run returns errorKind and forces pendingAction: null
    const failed = await s.run(ag.id, {
      biz: owner.businessId,
      status: 'failed',
      error: 'tool crashed',
      errorKind: 'agent',
      endedAt: new Date(),
    });
    await s.app.db.insert(schema.approvalRequests).values({
      id: newId('approval'),
      runId: failed.runId,
      serverId: srv.id,
      toolName: 'tool_orphan',
      decisionHash: 'hash_orphan',
      expiresAt: future,
    });

    const resFailed = await v1.get<ExternalRunStatus>(`v1/runs/${failed.runId}`);
    expect(resFailed.errorKind).toBe('agent');
    expect(resFailed.pendingAction).toBeNull();
  });

  it('4. POST /api/v1/runs returns field-level errors[] on invalid payload and inbound webhook uses Idempotency-Key', async () => {
    const owner = await s.account('admin');
    const ag = await s.agent({}, owner.api);
    const tok = await owner.api.post<ApiTokenCreateResult>('integrations/tokens', {
      name: T.u('v1-create-tok'),
      scopes: ['runs.create', 'runs.read'],
    });
    tokenIds.push(tok.id);
    const v1 = s.anon.with({ authorization: `Bearer ${tok.token}` });

    const invalidRes = await v1.raw('POST', 'v1/runs', { agentId: '', message: '' }, 400);
    const invalidProb = problemSchema.parse(invalidRes.json());
    expect(invalidProb.code).toBe('INVALID_INPUT');
    expect(invalidProb.errors?.length).toBeGreaterThanOrEqual(2);
    expect(invalidProb.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: '/agentId' }),
        expect.objectContaining({ path: '/message' }),
      ]),
    );

    const inEp = await owner.api.post<WebhookEndpointCreateResult>('integrations/webhooks', {
      name: T.u('wh-idem'),
      direction: 'inbound',
      agentId: ag.id,
    });
    endpointIds.push(inEp.id);

    const eventId = T.u('evt');
    const rawBody = JSON.stringify({ eventId, message: 'hello from webhook' });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = signWebhook(inEp.secret, ts, rawBody);

    // Mismatched Idempotency-Key rejected
    const badRes = await s.app.app.request(
      new Request(`http://localhost/api/webhooks/inbound/${inEp.id}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-agentport-timestamp': ts,
          'x-agentport-signature': sig,
          'idempotency-key': 'wrong_key',
        },
        body: rawBody,
      }),
    );
    expect(badRes.status).toBe(400);
    const badProb = problemSchema.parse(await badRes.json());
    expect(badProb.message).toContain('Idempotency-Key');

    // Matching Idempotency-Key succeeds and replays idempotently
    const okRes = await s.app.app.request(
      new Request(`http://localhost/api/webhooks/inbound/${inEp.id}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-agentport-timestamp': ts,
          'x-agentport-signature': sig,
          'idempotency-key': eventId,
        },
        body: rawBody,
      }),
    );
    expect(okRes.status).toBe(202);
    const accepted = externalRunAcceptedSchema.parse(await okRes.json());
    s.tr.runs.push(accepted.runId);

    const replayRes = await s.app.app.request(
      new Request(`http://localhost/api/webhooks/inbound/${inEp.id}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-agentport-timestamp': ts,
          'x-agentport-signature': sig,
          'idempotency-key': eventId,
        },
        body: rawBody,
      }),
    );
    expect(replayRes.status).toBe(200);
    const replayed = externalRunAcceptedSchema.parse(await replayRes.json());
    expect(replayed).toMatchObject({ runId: accepted.runId, replayed: true });

    // Agent 停用后，已受理的外部 Idempotency-Key 重放（v1/runs 与 inbound webhook）仍应返回原运行
    const v1Key = T.u('v1-disabled-idem');
    const v1First = await v1
      .with({ 'idempotency-key': v1Key })
      .post<{ runId: string; conversationId: string }>('v1/runs', { agentId: ag.id, message: 'before disable' }, 202);
    s.tr.runs.push(v1First.runId);

    const runArr = s.app.client.array([accepted.runId, v1First.runId], 'TEXT');
    await s.sql("update agent_runs set status='succeeded', ended_at=now() where id = any($1::text[])", [runArr]);
    await owner.api.patch(`agents/${ag.id}`, { enabled: false });

    const v1Replay = await v1
      .with({ 'idempotency-key': v1Key })
      .post<{ runId: string; replayed?: boolean }>('v1/runs', { agentId: ag.id, message: 'before disable' }, 200);
    expect(v1Replay).toMatchObject({ runId: v1First.runId, replayed: true });

    const whReplayAfterDisable = await s.app.app.request(
      new Request(`http://localhost/api/webhooks/inbound/${inEp.id}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-agentport-timestamp': ts,
          'x-agentport-signature': sig,
          'idempotency-key': eventId,
        },
        body: rawBody,
      }),
    );
    expect(whReplayAfterDisable.status).toBe(200);
    expect(externalRunAcceptedSchema.parse(await whReplayAfterDisable.json())).toMatchObject({
      runId: accepted.runId,
      replayed: true,
    });

    // 全新 Idempotency-Key 在停用状态下仍应被拒绝（409 AGENT_DISABLED）
    await v1
      .with({ 'idempotency-key': T.u('v1-new-disabled') })
      .prob('POST', 'v1/runs', 'AGENT_DISABLED', { agentId: ag.id, message: 'new after disable' });
    await owner.api.patch(`agents/${ag.id}`, { enabled: true });

    // Inbound webhook 畸形 JSON、流读取失败与含控制字符的 eventId 均返回 400 INVALID_INPUT
    const badJsonBody = '{not-json';
    const badJsonSig = signWebhook(inEp.secret, ts, badJsonBody);
    const badJsonRes = await s.app.app.request(
      new Request(`http://localhost/api/webhooks/inbound/${inEp.id}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-agentport-timestamp': ts,
          'x-agentport-signature': badJsonSig,
        },
        body: badJsonBody,
      }),
    );
    expect(badJsonRes.status).toBe(400);
    expect(problemSchema.parse(await badJsonRes.json()).code).toBe('INVALID_INPUT');

    const ctrlEventId = `evt\x07bad-${T.u('ctrl')}`;
    const ctrlBody = JSON.stringify({ eventId: ctrlEventId, message: 'ctrl test' });
    const ctrlSig = signWebhook(inEp.secret, ts, ctrlBody);
    const ctrlRes = await s.app.app.request(
      new Request(`http://localhost/api/webhooks/inbound/${inEp.id}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-agentport-timestamp': ts,
          'x-agentport-signature': ctrlSig,
        },
        body: ctrlBody,
      }),
    );
    expect(ctrlRes.status).toBe(400);
    expect(problemSchema.parse(await ctrlRes.json()).code).toBe('INVALID_INPUT');
    const badKeyRows = await s.sql<{ id: string }>(
      'select id from external_request_keys where source_id = $1 and idempotency_key = $2',
      [inEp.id, ctrlEventId],
    );
    expect(badKeyRows).toHaveLength(0);

    const brokenStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('aborted upload stream'));
      },
    });
    const streamErrRes = await s.app.app.request(
      new Request(`http://localhost/api/webhooks/inbound/${inEp.id}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '20' },
        body: brokenStream,
      }),
    );
    expect(streamErrRes.status).toBe(400);
    expect(problemSchema.parse(await streamErrRes.json()).code).toBe('INVALID_INPUT');

    // 入队 503 失败后重放成功时，必须补写幂等审计记录（且再次重放保持单条）
    const outageKey = T.u('v1-outage-replay');
    const q = getQueue();
    const origAdd = q.add.bind(q);
    try {
      q.add = (async () => {
        throw new Error('simulated enqueue failure');
      }) as typeof q.add;
      await v1
        .with({ 'idempotency-key': outageKey })
        .prob('POST', 'v1/runs', 'SERVICE_UNAVAILABLE', { agentId: ag.id, message: 'outage message' });
    } finally {
      q.add = origAdd;
    }
    const failedRunId = await s.val<string>(
      'select run_id from external_request_keys where source_id = $1 and idempotency_key = $2',
      [tok.id, outageKey],
    );
    expect(failedRunId).toBeTruthy();
    s.tr.runs.push(failedRunId!);
    expect(
      await s.sql("select id from audit_log where target = $1 and action = 'integration.api_run.submitted'", [
        failedRunId!,
      ]),
    ).toHaveLength(0);

    const recovered = await v1
      .with({ 'idempotency-key': outageKey })
      .post<{ runId: string; replayed?: boolean }>('v1/runs', { agentId: ag.id, message: 'outage message' }, 200);
    expect(recovered).toMatchObject({ runId: failedRunId, replayed: true });
    expect(
      await s.sql("select id from audit_log where target = $1 and action = 'integration.api_run.submitted'", [
        failedRunId!,
      ]),
    ).toHaveLength(1);

    await v1
      .with({ 'idempotency-key': outageKey })
      .post<{ runId: string; replayed?: boolean }>('v1/runs', { agentId: ag.id, message: 'outage message' }, 200);
    expect(
      await s.sql("select id from audit_log where target = $1 and action = 'integration.api_run.submitted'", [
        failedRunId!,
      ]),
    ).toHaveLength(1);
  });

  it('5. DELETE /api/me/output-shares/:id is removed while DELETE /api/output-shares/:id remains active', async () => {
    const res = await s.raw('DELETE', 'me/output-shares/shr_nonexistent');
    expect(res.statusCode).toBe(404);
    expect(res.json<{ code?: string }>().code).not.toBe('CONFLICT');
  });
});
