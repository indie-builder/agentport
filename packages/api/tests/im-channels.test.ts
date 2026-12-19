import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createCipheriv, createHmac } from 'node:crypto';

import { encryptSecrets, isAppError } from '@agentport/core';
import { createServiceLogger } from '@agentport/core/logger';
import { type Database, newId, repo } from '@agentport/db';
import type { ErrorCode, Principal } from '@agentport/shared';
import { call } from '@orpc/server';
import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

import type { Config } from '../src/config.js';
import type { AuthService } from '../src/http/auth.js';
import type { HttpEnv, RequestContext } from '../src/http/context.js';
import { errorProblem } from '../src/http/errors.js';
import { createSecurity } from '../src/http/security.js';
import {
  assertDingtalkWebhookUrl,
  decryptFeishuPayload,
  decryptWecomPayload,
  deriveImSessionKey,
  encryptWecomPayload,
  parseImInboundRequest,
  parseImSlashCommand,
  sendImReply,
  testImChannelConnection,
  verifyDingtalkSignature,
  verifyFeishuSignature,
  verifySlackSignature,
  verifyWecomSignature,
} from '../src/modules/integrations/im-adapters.js';
import { claimImEventDedupe, registerImHttp } from '../src/modules/integrations/im-http.js';
import { integrationsRouter } from '../src/modules/integrations/router.js';

const APP_SECRET_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64url');
const silentLogger = createServiceLogger({ service: 'api', env: 'test', version: '0.0.0', level: 'silent' });
const WECOM_AES_KEY = Buffer.alloc(32, 0x42).toString('base64').replace(/=+$/, '');
const VALID_CHANNEL_ID = newId('imChannel');
const VALID_AGENT_ID = newId('agent');

const spies: Array<{ mockRestore(): void }> = [];
afterEach(() => {
  while (spies.length > 0) spies.pop()?.mockRestore();
});

function trackSpy<T extends { mockRestore(): void }>(s: T): T {
  spies.push(s);
  return s;
}

function makeCtx(overrides: Partial<RequestContext> = {}): RequestContext {
  const principal: Principal = {
    kind: 'user',
    authUserId: 'usr_1',
    businessId: 'biz_admin',
    username: 'admin',
    name: 'Admin',
    roles: [],
    grants: [
      { permissionId: 'integrations.read', scope: 'platform' },
      { permissionId: 'integrations.manage', scope: 'platform' },
      { permissionId: 'agents.use', scope: 'platform' },
    ],
  };
  const fakeDb = {} as Database;
  Object.assign(fakeDb, {
    transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(fakeDb),
  });
  return {
    db: fakeDb,
    client: {} as RequestContext['client'],
    config: {
      NODE_ENV: 'test',
      APP_SECRET_KEY,
      REDIS_URL: 'redis://127.0.0.1:6379',
      WEBHOOK_PRIVATE_HOST_ALLOWLIST: '',
    } as Config,
    log: silentLogger,
    auth: {} as AuthService,
    authenticate: async () => undefined,
    passwordCrypto: {} as RequestContext['passwordCrypto'],
    principal,
    requestId: 'req_im_test',
    request: new Request('http://127.0.0.1/api/integrations/im-channels'),
    responseHeaders: new Headers(),
    remoteAddress: '127.0.0.1',
    startedAt: 0,
    limit: async () => undefined,
    limitGlobal: async () => undefined,
    ...overrides,
  };
}

async function expectAppError(fn: () => unknown, expectedCode: ErrorCode) {
  try {
    await fn();
  } catch (err) {
    expect(isAppError(err)).toBe(true);
    if (isAppError(err)) expect(err.code).toBe(expectedCode);
    return;
  }
  throw new Error(`Expected AppError(${expectedCode})`);
}

function encryptFeishuForTest(encryptKey: string, plaintext: string): string {
  const key = Buffer.from(new Bun.CryptoHasher('sha256').update(encryptKey).digest());
  const iv = Buffer.alloc(16, 0x11);
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  return Buffer.concat([iv, cipher.update(plaintext, 'utf8'), cipher.final()]).toString('base64');
}

describe('IM platform verifiers, crypto, and SSRF protection', () => {
  test('Feishu: verifies X-Lark-Signature, decrypts AES-256-CBC body from secrets, blocks header-stripped replay, handles challenge & text message', async () => {
    const nowMs = 1_700_000_000_000;
    const ts = String(Math.floor(nowMs / 1000));
    const nonce = 'nonce_abc';
    const encryptKey = 'feishu_enc_key_123';
    const verificationToken = 'feishu_ver_tok';

    const innerChallenge = JSON.stringify({
      type: 'url_verification',
      token: verificationToken,
      challenge: 'chal_999',
    });
    const encrypted = encryptFeishuForTest(encryptKey, innerChallenge);
    expect(decryptFeishuPayload(encryptKey, encrypted)).toBe(innerChallenge);

    const rawBody = JSON.stringify({ encrypt: encrypted });
    const sig = new Bun.CryptoHasher('sha256').update(ts + nonce + encryptKey + rawBody).digest('hex');
    expect(verifyFeishuSignature({ timestamp: ts, nonce, encryptKey, rawBody, signature: sig, nowMs })).toBe(true);
    expect(verifyFeishuSignature({ timestamp: ts, nonce, encryptKey, rawBody, signature: 'bad', nowMs })).toBe(false);
    expect(
      verifyFeishuSignature({
        timestamp: String(Math.floor(nowMs / 1000) - 301),
        nonce,
        encryptKey,
        rawBody,
        signature: sig,
        nowMs,
      }),
    ).toBe(false);

    const challengeRes = parseImInboundRequest(
      'feishu',
      {},
      { encryptKey, verificationToken },
      {
        method: 'POST',
        headers: new Headers({
          'x-lark-signature': sig,
          'x-lark-request-timestamp': ts,
          'x-lark-request-nonce': nonce,
        }),
        query: {},
        rawBody,
        nowMs,
      },
    );
    expect(challengeRes.kind).toBe('challenge');
    if (challengeRes.kind === 'challenge') expect(JSON.parse(challengeRes.body)).toEqual({ challenge: 'chal_999' });

    const eventBody = JSON.stringify({
      header: { event_id: 'evt_f1', event_type: 'im.message.receive_v1', token: verificationToken },
      event: {
        sender: { sender_id: { open_id: 'ou_alice' } },
        message: {
          message_id: 'om_100',
          chat_id: 'oc_group1',
          root_id: 'om_root',
          message_type: 'text',
          content: JSON.stringify({ text: '@_user_1 你好飞书' }),
        },
      },
    });
    const encEventRaw = JSON.stringify({ encrypt: encryptFeishuForTest(encryptKey, eventBody) });
    // Stripping signature headers on encrypted non-challenge event MUST fail with UNAUTHORIZED
    await expectAppError(
      () =>
        parseImInboundRequest(
          'feishu',
          {},
          { encryptKey, verificationToken },
          { method: 'POST', headers: new Headers(), query: {}, rawBody: encEventRaw, nowMs },
        ),
      'UNAUTHORIZED',
    );
    const encEventSig = new Bun.CryptoHasher('sha256').update(ts + nonce + encryptKey + encEventRaw).digest('hex');
    const parsed = parseImInboundRequest(
      'feishu',
      {},
      { encryptKey, verificationToken },
      {
        method: 'POST',
        headers: new Headers({
          'x-lark-signature': encEventSig,
          'x-lark-request-timestamp': ts,
          'x-lark-request-nonce': nonce,
        }),
        query: {},
        rawBody: encEventRaw,
        nowMs,
      },
    );
    expect(parsed.kind).toBe('message');
    if (parsed.kind === 'message') {
      expect(parsed.eventId).toBe('evt_f1');
      expect(parsed.text).toBe('你好飞书');
      expect(parsed.userId).toBe('ou_alice');
      expect(parsed.channelId).toBe('oc_group1');
      expect(parsed.threadId).toBe('om_root');
      expect(parsed.replyContext).toEqual({ platform: 'feishu', messageId: 'om_100' });
    }
  });

  test('WeCom: verifies SHA-1 msg_signature with replay window, AES-256-CBC PKCS#7 decrypts echostr & XML, rejects corpId mismatch', async () => {
    const token = 'wecom_token_1';
    const nowMs = 1_700_000_000_000;
    const timestamp = '1700000000';
    const nonce = 'nonce_wc';
    const corpId = 'ww_corp_123';
    const echostr = encryptWecomPayload(WECOM_AES_KEY, 'hello_echostr', corpId);
    const sig = new Bun.CryptoHasher('sha1').update([token, timestamp, nonce, echostr].sort().join('')).digest('hex');

    expect(verifyWecomSignature({ token, timestamp, nonce, encrypted: echostr, msgSignature: sig, nowMs })).toBe(true);
    const staleTs = String(Number(timestamp) - 301);
    const staleSig = new Bun.CryptoHasher('sha1')
      .update([token, staleTs, nonce, echostr].sort().join(''))
      .digest('hex');
    expect(
      verifyWecomSignature({ token, timestamp: staleTs, nonce, encrypted: echostr, msgSignature: staleSig, nowMs }),
    ).toBe(false);
    expect(
      verifyWecomSignature({ token, timestamp: 'not-a-ts', nonce, encrypted: echostr, msgSignature: sig, nowMs }),
    ).toBe(false);
    expect(decryptWecomPayload(WECOM_AES_KEY, echostr, corpId)).toBe('hello_echostr');
    await expectAppError(() => decryptWecomPayload(WECOM_AES_KEY, echostr, 'ww_other_corp'), 'FORBIDDEN');

    const getRes = parseImInboundRequest(
      'wecom',
      { corpId },
      { token, encodingAesKey: WECOM_AES_KEY },
      {
        method: 'GET',
        headers: new Headers(),
        query: { msg_signature: sig, timestamp, nonce, echostr },
        rawBody: '',
        nowMs,
      },
    );
    expect(getRes).toEqual({
      kind: 'challenge',
      status: 200,
      body: 'hello_echostr',
      contentType: 'text/plain; charset=utf-8',
    });

    const plainXml =
      '<xml><ToUserName><![CDATA[ww_corp_123]]></ToUserName><FromUserName><![CDATA[zhangsan]]></FromUserName><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[查询报价]]></Content><MsgId>123456789</MsgId><AgentID>1000002</AgentID></xml>';
    const encXml = encryptWecomPayload(WECOM_AES_KEY, plainXml, corpId);
    const postSig = new Bun.CryptoHasher('sha1')
      .update([token, timestamp, nonce, encXml].sort().join(''))
      .digest('hex');
    const postRes = parseImInboundRequest(
      'wecom',
      { corpId },
      { token, encodingAesKey: WECOM_AES_KEY },
      {
        method: 'POST',
        headers: new Headers(),
        query: { msg_signature: postSig, timestamp, nonce },
        rawBody: `<xml><Encrypt><![CDATA[${encXml}]]></Encrypt></xml>`,
        nowMs,
      },
    );
    expect(postRes.kind).toBe('message');
    if (postRes.kind === 'message') {
      expect(postRes.eventId).toBe('123456789');
      expect(postRes.text).toBe('查询报价');
      expect(postRes.userId).toBe('zhangsan');
      expect(postRes.replyContext).toEqual({ platform: 'wecom', toUser: 'zhangsan', agentId: '1000002' });
    }
  });

  test('DingTalk: verifies HMAC-SHA256 sign, rejects stale > 1h, and enforces *.dingtalk.com SSRF guard', async () => {
    const appSecret = 'dt_secret_xyz_999';
    const nowMs = 1_700_000_000_000;
    const ts = String(nowMs);
    const sign = createHmac('sha256', appSecret).update(`${ts}\n${appSecret}`).digest('base64');

    expect(verifyDingtalkSignature({ timestamp: ts, sign, appSecret, nowMs })).toBe(true);
    expect(verifyDingtalkSignature({ timestamp: String(nowMs - 3_600_001), sign, appSecret, nowMs })).toBe(false);

    expect(assertDingtalkWebhookUrl('https://oapi.dingtalk.com/robot/sendBySession?session=abc').hostname).toBe(
      'oapi.dingtalk.com',
    );
    await expectAppError(() => assertDingtalkWebhookUrl('https://evil.example.com/hook'), 'FORBIDDEN');
    await expectAppError(() => assertDingtalkWebhookUrl('http://oapi.dingtalk.com/hook'), 'INVALID_URL');
    await expectAppError(() => assertDingtalkWebhookUrl('https://169.254.169.254/latest'), 'FORBIDDEN');

    const rawBody = JSON.stringify({
      msgId: 'dt_msg_1',
      msgtype: 'text',
      text: { content: '  帮我总结  ' },
      senderStaffId: 'staff_01',
      conversationId: 'cid_dt_1',
      sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=abc',
    });
    const res = parseImInboundRequest(
      'dingtalk',
      {},
      { appSecret },
      { method: 'POST', headers: new Headers({ timestamp: ts, sign }), query: {}, rawBody, nowMs },
    );
    expect(res.kind).toBe('message');
    if (res.kind === 'message') {
      expect(res.text).toBe('帮我总结');
      expect(res.userId).toBe('staff_01');
      expect(res.channelId).toBe('cid_dt_1');
    }

    // Reject malicious sessionWebhook inside payload
    const badPayload = JSON.stringify({
      msgId: 'dt_msg_2',
      msgtype: 'text',
      text: { content: 'hi' },
      sessionWebhook: 'https://attacker.tld/steal',
    });
    await expectAppError(
      () =>
        parseImInboundRequest(
          'dingtalk',
          {},
          { appSecret },
          { method: 'POST', headers: new Headers({ timestamp: ts, sign }), query: {}, rawBody: badPayload, nowMs },
        ),
      'FORBIDDEN',
    );
  });

  test('Slack: verifies v0=HMAC-SHA256 signature, rejects stale > 5m, ignores bot_id, parses app_mention', () => {
    const signingSecret = 'slack_signing_secret_001';
    const nowMs = 1_700_000_000_000;
    const ts = String(Math.floor(nowMs / 1000));
    const signBody = (body: string, t = ts) =>
      `v0=${createHmac('sha256', signingSecret).update(`v0:${t}:${body}`).digest('hex')}`;

    const challengeBody = JSON.stringify({ type: 'url_verification', challenge: 'slack_chal_1' });
    const chalSig = signBody(challengeBody);
    expect(
      verifySlackSignature({ timestamp: ts, signature: chalSig, signingSecret, rawBody: challengeBody, nowMs }),
    ).toBe(true);
    expect(
      verifySlackSignature({
        timestamp: String(Math.floor(nowMs / 1000) - 301),
        signature: signBody(challengeBody, String(Math.floor(nowMs / 1000) - 301)),
        signingSecret,
        rawBody: challengeBody,
        nowMs,
      }),
    ).toBe(false);

    const chalRes = parseImInboundRequest(
      'slack',
      {},
      { signingSecret },
      {
        method: 'POST',
        headers: new Headers({ 'x-slack-request-timestamp': ts, 'x-slack-signature': chalSig }),
        query: {},
        rawBody: challengeBody,
        nowMs,
      },
    );
    expect(chalRes.kind).toBe('challenge');

    const botBody = JSON.stringify({
      type: 'event_callback',
      event_id: 'Ev_bot',
      event: { type: 'message', bot_id: 'B123', user: 'U_BOT', text: 'loop', channel: 'C1', ts: '1.1' },
    });
    const botRes = parseImInboundRequest(
      'slack',
      {},
      { signingSecret },
      {
        method: 'POST',
        headers: new Headers({ 'x-slack-request-timestamp': ts, 'x-slack-signature': signBody(botBody) }),
        query: {},
        rawBody: botBody,
        nowMs,
      },
    );
    expect(botRes).toEqual({ kind: 'ignore', reason: 'bot_message' });

    const mentionBody = JSON.stringify({
      type: 'event_callback',
      event_id: 'Ev_real',
      event: {
        type: 'app_mention',
        user: 'U_ALICE',
        text: '<@U_BOT> /clear',
        channel: 'C_ENG',
        ts: '1700000.100',
        thread_ts: '1700000.001',
      },
    });
    const mentionRes = parseImInboundRequest(
      'slack',
      { botUserId: 'U_BOT' },
      { signingSecret },
      {
        method: 'POST',
        headers: new Headers({ 'x-slack-request-timestamp': ts, 'x-slack-signature': signBody(mentionBody) }),
        query: {},
        rawBody: mentionBody,
        nowMs,
      },
    );
    expect(mentionRes.kind).toBe('message');
    if (mentionRes.kind === 'message') {
      expect(mentionRes.text).toBe('/clear');
      expect(parseImSlashCommand(mentionRes.text)).toBe('clear');
      expect(deriveImSessionKey('thread', mentionRes)).toBe('thread:C_ENG:1700000.001');
      expect(deriveImSessionKey('user', mentionRes)).toBe('user:U_ALICE');
      expect(deriveImSessionKey('channel', mentionRes)).toBe('channel:C_ENG');
    }
  });

  test('outbound testImChannelConnection & sendImReply call SSRF guard and handle all 4 platforms', async () => {
    const guardedUrls: string[] = [];
    const seenRedirects: Array<RequestInit['redirect']> = [];
    const assertEndpoint = async (url: string) => {
      guardedUrls.push(url);
    };
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seenRedirects.push(init?.redirect);
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('tenant_access_token')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 't_feishu' }), { status: 200 });
      }
      if (url.includes('cgi-bin/gettoken')) {
        return new Response(JSON.stringify({ errcode: 0, access_token: 't_wecom' }), { status: 200 });
      }
      if (url.includes('auth.test')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, code: 0, errcode: 0 }), { status: 200 });
    }) as typeof fetch;
    const guard = { nodeEnv: 'test', allowlist: '', assertEndpoint, fetchImpl: mockFetch };

    const feishu = await testImChannelConnection({
      platform: 'feishu',
      config: { appId: 'cli_1' },
      secrets: { appSecret: 'sec_1' },
      guard,
    });
    expect(feishu.ok).toBe(true);

    const wecom = await testImChannelConnection({
      platform: 'wecom',
      config: { corpId: 'ww_1' },
      secrets: { corpSecret: 'csec_1', encodingAesKey: WECOM_AES_KEY },
      guard,
    });
    expect(wecom.ok).toBe(true);

    const slack = await testImChannelConnection({
      platform: 'slack',
      config: {},
      secrets: { botToken: 'xoxb-1', signingSecret: 'ssec_1' },
      guard,
    });
    expect(slack.ok).toBe(true);

    const dingtalk = await testImChannelConnection({
      platform: 'dingtalk',
      config: {},
      secrets: { appSecret: 'dt_secret_123456' },
      guard,
    });
    expect(dingtalk.ok).toBe(true);

    await sendImReply({
      config: {},
      secrets: { botToken: 'xoxb-1' },
      replyContext: { platform: 'slack', channel: 'C1', threadTs: '1.1' },
      text: '回复内容',
      guard,
    });
    expect(guardedUrls.some((u) => u.includes('/api/chat.postMessage'))).toBe(true);
    expect(seenRedirects.length).toBeGreaterThan(0);
    expect(seenRedirects.every((r) => r === 'error')).toBe(true);
  });
});

describe('IM HTTP callback route, deduplication, CORS bypass, and oRPC CRUD', () => {
  test('claimImEventDedupe uses Redis NX semantics with 300s TTL', async () => {
    const seen = new Set<string>();
    const execSet = async (key: string, ttl: number) => {
      expect(ttl).toBe(300);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    };
    expect(await claimImEventDedupe('redis://unused', VALID_CHANNEL_ID, 'evt_1', execSet)).toBe(true);
    expect(await claimImEventDedupe('redis://unused', VALID_CHANNEL_ID, 'evt_1', execSet)).toBe(false);
  });

  test('security middleware bypasses CORS for /api/im/callback/ and callback route handles Slack challenge', async () => {
    const signingSecret = 'slack_cb_secret';
    const encryptedSecrets = await encryptSecrets({ signingSecret, botToken: 'xoxb-test' }, APP_SECRET_KEY);
    const now = new Date();
    trackSpy(spyOn(repo.imChannels, 'getImChannelInternal')).mockResolvedValue({
      id: VALID_CHANNEL_ID,
      agentId: VALID_AGENT_ID,
      agentName: 'Helper',
      platform: 'slack',
      name: 'Slack Bot',
      enabled: true,
      sessionMode: 'user',
      config: {},
      encryptedSecrets,
      welcomeMessage: 'Hello',
      createdBy: 'biz_admin',
      createdAt: now,
      updatedAt: now,
    });

    const ctx = makeCtx();
    const app = new Hono<HttpEnv>();
    const security = createSecurity({
      db: ctx.db,
      client: ctx.client,
      config: { ...ctx.config, CORS_ORIGINS: 'https://trusted.example.com' } as Config,
      log: silentLogger,
      auth: ctx.auth,
      authenticate: ctx.authenticate,
      passwordCrypto: ctx.passwordCrypto,
    });
    for (const mw of security.middleware) app.use('*', mw);
    app.use('*', async (c, next) => {
      c.set('context', makeCtx({ request: c.req.raw }));
      await next();
    });
    app.onError((err, c) => {
      const p = errorProblem('req_im', err);
      return c.json(p, p.status as ContentfulStatusCode);
    });
    registerImHttp(app);

    const body = JSON.stringify({ type: 'url_verification', challenge: 'ok_chal' });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = `v0=${createHmac('sha256', signingSecret).update(`v0:${ts}:${body}`).digest('hex')}`;

    const res = await app.request(`http://127.0.0.1/api/im/callback/${VALID_CHANNEL_ID}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://untrusted.slack.com',
        'x-slack-request-timestamp': ts,
        'x-slack-signature': sig,
      },
      body,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ challenge: 'ok_chal' });

    // Invalid signature is rejected with 401
    const badRes = await app.request(`http://127.0.0.1/api/im/callback/${VALID_CHANNEL_ID}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-slack-request-timestamp': ts,
        'x-slack-signature': 'v0=deadbeef',
      },
      body,
    });
    expect(badRes.status).toBe(401);
  });

  test('integrations.imChannels.create encrypts secrets, writes audit in tx, and never echoes plaintext secrets', async () => {
    const now = new Date();
    let storedEncrypted: string | null = null;
    const auditedActions: Array<{ action: string; input: unknown }> = [];
    trackSpy(spyOn(repo.access, 'getAgentRelation')).mockResolvedValue({
      exists: true,
      isDefault: false,
      ownerBusinessId: 'biz_admin',
      canUse: true,
      canMaintain: true,
      organizationVisible: true,
      inactive: false,
    });
    trackSpy(spyOn(repo.imChannels, 'createImChannel')).mockImplementation(async (_db, input) => {
      storedEncrypted = input.encryptedSecrets ?? null;
      return {
        id: VALID_CHANNEL_ID,
        agentId: input.agentId,
        agentName: 'Support Bot',
        platform: input.platform,
        name: input.name,
        enabled: input.enabled ?? true,
        sessionMode: input.sessionMode ?? 'user',
        config: input.config ?? {},
        encryptedSecrets: input.encryptedSecrets ?? null,
        welcomeMessage: input.welcomeMessage ?? null,
        createdBy: input.createdBy,
        createdAt: now,
        updatedAt: now,
      };
    });
    trackSpy(spyOn(repo.audit, 'writeAuditInTx')).mockImplementation(async (_tx, entry) => {
      auditedActions.push({ action: entry.action, input: entry.input });
    });

    const created = await call(
      integrationsRouter.imChannels.create,
      {
        body: {
          agentId: VALID_AGENT_ID,
          platform: 'feishu',
          name: 'Engineering Feishu',
          enabled: true,
          sessionMode: 'thread',
          config: { appId: 'cli_feishu_1' },
          secrets: {
            appSecret: 'feishu-super-secret',
            encryptKey: 'feishu-encrypt-secret',
            verificationToken: 'feishu-verify-secret',
          },
          welcomeMessage: 'Hi!',
        },
      },
      { context: makeCtx() },
    );

    expect(created.hasSecrets).toBe(true);
    expect(created.callbackPath).toBe(`/api/im/callback/${VALID_CHANNEL_ID}`);
    const serialized = JSON.stringify(created);
    expect(serialized).not.toContain('feishu-super-secret');
    expect(serialized).not.toContain('feishu-encrypt-secret');
    expect(serialized).not.toContain('feishu-verify-secret');
    expect(storedEncrypted).not.toBeNull();
    expect(storedEncrypted).not.toContain('feishu-encrypt-secret');
    expect(auditedActions).toHaveLength(1);
    expect(auditedActions[0]?.action).toBe('integration.im_channel.created');
    expect(JSON.stringify(auditedActions[0]?.input)).not.toContain('feishu-super-secret');
  });
});
