import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { fail } from '@agentport/core';
import { assertServerEndpoint } from '@agentport/core/net-guard';
import { isRecord } from '@agentport/core/record';
import type * as S from '@agentport/shared';

export type ImChannelSecrets = S.ImChannelSecretsInput;

export type ImReplyContext =
  | { platform: 'feishu'; messageId: string }
  | { platform: 'wecom'; toUser: string; agentId?: string | undefined }
  | { platform: 'dingtalk'; sessionWebhook: string }
  | { platform: 'slack'; channel: string; threadTs?: string | undefined };

export interface ImParsedMessage {
  kind: 'message';
  eventId: string;
  text: string;
  userId: string;
  channelId: string;
  threadId?: string | undefined;
  replyContext: ImReplyContext;
}

export type ImInboundResult =
  | { kind: 'challenge'; status: number; body: string; contentType: string }
  | { kind: 'ignore'; reason: string }
  | ImParsedMessage;

export interface ImInboundRequest {
  method: 'GET' | 'POST';
  headers: Headers;
  query: Record<string, string | undefined>;
  rawBody: string;
  nowMs?: number | undefined;
}

export interface ImEndpointGuardOptions {
  nodeEnv: string | undefined;
  allowlist: string;
  assertEndpoint?: ((url: string) => Promise<void>) | undefined;
  fetchImpl?: typeof fetch | undefined;
}

const FEISHU_DEFAULT_BASE = 'https://open.feishu.cn';
const WECOM_DEFAULT_BASE = 'https://qyapi.weixin.qq.com';
const SLACK_DEFAULT_BASE = 'https://slack.com';
const DINGTALK_MAX_SKEW_MS = 3_600_000;
const SLACK_MAX_SKEW_SEC = 300;
const WECOM_MAX_SKEW_SEC = 300;
const FEISHU_MAX_SKEW_SEC = 300;
const OUTBOUND_TIMEOUT_MS = 10_000;

function safeEqualUtf8(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function headerCI(headers: Headers, name: string): string | undefined {
  const val = headers.get(name);
  return val === null || val === '' ? undefined : val;
}

function stripBaseUrl(raw: string | undefined, fallback: string): string {
  return (raw?.trim() || fallback).replace(/\/+$/, '');
}

function parseJsonObject(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    fail('INVALID_INPUT', 'IM 回调载荷不是合法的 JSON');
  }
  if (!isRecord(parsed)) fail('INVALID_INPUT', 'IM 回调载荷必须是 JSON 对象');
  return parsed;
}

function readString(obj: Record<string, unknown>, key: string): string | undefined {
  const v = obj[key];
  return typeof v === 'string' ? v : undefined;
}

function readNestedRecord(obj: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const v = obj[key];
  return isRecord(v) ? v : undefined;
}

export function deriveImSessionKey(
  mode: S.ImSessionMode,
  msg: Pick<ImParsedMessage, 'userId' | 'channelId' | 'threadId'>,
): string {
  if (mode === 'channel') return `channel:${msg.channelId}`;
  if (mode === 'thread') return `thread:${msg.channelId}:${msg.threadId ?? msg.userId}`;
  return `user:${msg.userId}`;
}

export function parseImSlashCommand(rawText: string): 'help' | 'clear' | 'stop' | null {
  const cleaned = rawText
    .replace(/<@[A-Z0-9_-]+>/gi, ' ')
    .replace(/@_user_\d+/g, ' ')
    .trim();
  const cmd = cleaned.split(/\s+/)[0]?.toLowerCase();
  if (cmd === '/help' || cmd === '/clear' || cmd === '/stop') return cmd.slice(1) as 'help' | 'clear' | 'stop';
  return null;
}

function cleanInboundText(rawText: string): string {
  return rawText
    .replace(/<@[A-Z0-9_-]+>/gi, ' ')
    .replace(/@_user_\d+/g, ' ')
    .trim();
}

// ── Feishu ────────────────────────────────────────────────────────────────────

export function verifyFeishuSignature(input: {
  timestamp: string;
  nonce: string;
  encryptKey: string;
  rawBody: string;
  signature: string;
  nowMs?: number | undefined;
}): boolean {
  const tsNum = Number(input.timestamp);
  if (!Number.isFinite(tsNum)) return false;
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  if (Math.abs(nowSec - tsNum) > FEISHU_MAX_SKEW_SEC) return false;
  const expected = new Bun.CryptoHasher('sha256')
    .update(input.timestamp + input.nonce + input.encryptKey + input.rawBody)
    .digest('hex');
  return safeEqualUtf8(expected, input.signature);
}

export function decryptFeishuPayload(encryptKey: string, encryptedBase64: string): string {
  const key = Buffer.from(new Bun.CryptoHasher('sha256').update(encryptKey).digest());
  const buf = Buffer.from(encryptedBase64, 'base64');
  if (buf.length <= 16) fail('UNAUTHORIZED', '飞书加密回调体长度非法');
  const iv = buf.subarray(0, 16);
  const cipher = buf.subarray(16);
  try {
    const decipher = createDecipheriv('aes-256-cbc', key, iv);
    return Buffer.concat([decipher.update(cipher), decipher.final()]).toString('utf8');
  } catch {
    fail('UNAUTHORIZED', '飞书回调解密失败');
  }
}

function handleFeishuInbound(secrets: ImChannelSecrets, req: ImInboundRequest): ImInboundResult {
  if (req.method !== 'POST') fail('INVALID_INPUT', '飞书回调仅支持 POST 请求');
  const encryptKey = secrets.encryptKey?.trim();
  const verificationToken = secrets.verificationToken?.trim();
  if (!encryptKey && !verificationToken) {
    fail('UNAUTHORIZED', '飞书渠道未配置加密密钥或校验令牌，拒绝处理未签名回调');
  }

  let bodyObj = parseJsonObject(req.rawBody);
  let signatureVerified = false;
  if (encryptKey) {
    const sig = headerCI(req.headers, 'x-lark-signature');
    const ts = headerCI(req.headers, 'x-lark-request-timestamp');
    const nonce = headerCI(req.headers, 'x-lark-request-nonce');
    if (sig || ts || nonce) {
      if (
        !sig ||
        !ts ||
        !nonce ||
        !verifyFeishuSignature({
          timestamp: ts,
          nonce,
          encryptKey,
          rawBody: req.rawBody,
          signature: sig,
          nowMs: req.nowMs,
        })
      ) {
        fail('UNAUTHORIZED', '飞书回调签名校验失败');
      }
      signatureVerified = true;
    } else if (typeof bodyObj.encrypt !== 'string') {
      fail('UNAUTHORIZED', '缺少飞书回调签名头');
    }
    if (typeof bodyObj.encrypt === 'string') {
      bodyObj = parseJsonObject(decryptFeishuPayload(encryptKey, bodyObj.encrypt));
    }
  }

  const isChallenge = readString(bodyObj, 'type') === 'url_verification';
  if (encryptKey && !isChallenge && !signatureVerified) {
    fail('UNAUTHORIZED', '缺少飞书回调签名头');
  }

  const headerObj = readNestedRecord(bodyObj, 'header');
  const payloadToken = readString(bodyObj, 'token') ?? (headerObj ? readString(headerObj, 'token') : undefined);
  if (verificationToken && (!payloadToken || !safeEqualUtf8(payloadToken, verificationToken))) {
    fail('UNAUTHORIZED', '飞书回调校验令牌不匹配');
  }

  if (isChallenge) {
    const challenge = readString(bodyObj, 'challenge') ?? '';
    return {
      kind: 'challenge',
      status: 200,
      body: JSON.stringify({ challenge }),
      contentType: 'application/json; charset=utf-8',
    };
  }

  const eventType = headerObj ? readString(headerObj, 'event_type') : undefined;
  if (eventType !== 'im.message.receive_v1') return { kind: 'ignore', reason: `unsupported_event:${eventType ?? ''}` };
  const eventObj = readNestedRecord(bodyObj, 'event');
  const messageObj = eventObj ? readNestedRecord(eventObj, 'message') : undefined;
  const senderObj = eventObj ? readNestedRecord(eventObj, 'sender') : undefined;
  const senderIdObj = senderObj ? readNestedRecord(senderObj, 'sender_id') : undefined;
  if (!messageObj) return { kind: 'ignore', reason: 'missing_message' };
  if (readString(messageObj, 'message_type') !== 'text') return { kind: 'ignore', reason: 'non_text_message' };
  const rawContent = readString(messageObj, 'content');
  if (!rawContent) return { kind: 'ignore', reason: 'empty_content' };
  let text = '';
  try {
    const parsedContent: unknown = JSON.parse(rawContent);
    if (isRecord(parsedContent) && typeof parsedContent.text === 'string') text = cleanInboundText(parsedContent.text);
  } catch {
    return { kind: 'ignore', reason: 'invalid_text_content' };
  }
  if (!text) return { kind: 'ignore', reason: 'blank_text' };

  const messageId = readString(messageObj, 'message_id') ?? '';
  const eventId = (headerObj ? readString(headerObj, 'event_id') : undefined) ?? messageId;
  if (!messageId || !eventId) return { kind: 'ignore', reason: 'missing_ids' };
  const userId =
    (senderIdObj ? (readString(senderIdObj, 'open_id') ?? readString(senderIdObj, 'user_id')) : undefined) ?? 'unknown';
  const chatId = readString(messageObj, 'chat_id') ?? userId;
  const threadId = readString(messageObj, 'root_id') ?? readString(messageObj, 'parent_id') ?? undefined;
  return {
    kind: 'message',
    eventId,
    text,
    userId,
    channelId: chatId,
    threadId,
    replyContext: { platform: 'feishu', messageId },
  };
}

// ── WeCom ─────────────────────────────────────────────────────────────────────

export function verifyWecomSignature(input: {
  token: string;
  timestamp: string;
  nonce: string;
  encrypted: string;
  msgSignature: string;
  nowMs?: number | undefined;
}): boolean {
  const tsNum = Number(input.timestamp);
  if (!Number.isFinite(tsNum) || !Number.isInteger(tsNum)) return false;
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  if (Math.abs(nowSec - tsNum) > WECOM_MAX_SKEW_SEC) return false;
  const joined = [input.token, input.timestamp, input.nonce, input.encrypted].sort().join('');
  const expected = new Bun.CryptoHasher('sha1').update(joined).digest('hex');
  return safeEqualUtf8(expected, input.msgSignature);
}

export function encryptWecomPayload(encodingAesKey: string, plaintext: string, corpId: string): string {
  const aesKey = Buffer.from(`${encodingAesKey}=`, 'base64');
  if (aesKey.length !== 32) fail('INVALID_INPUT', '企业微信 EncodingAESKey 长度不合法');
  const iv = aesKey.subarray(0, 16);
  const msgBuf = Buffer.from(plaintext, 'utf8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(msgBuf.length, 0);
  const corpBuf = Buffer.from(corpId, 'utf8');
  const raw = Buffer.concat([randomBytes(16), lenBuf, msgBuf, corpBuf]);
  const blockSize = 32;
  const padLen = blockSize - (raw.length % blockSize);
  const padded = Buffer.concat([raw, Buffer.alloc(padLen, padLen)]);
  const cipher = createCipheriv('aes-256-cbc', aesKey, iv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString('base64');
}

export function decryptWecomPayload(encodingAesKey: string, encryptedBase64: string, expectedCorpId?: string): string {
  const aesKey = Buffer.from(`${encodingAesKey}=`, 'base64');
  if (aesKey.length !== 32) fail('UNAUTHORIZED', '企业微信 EncodingAESKey 配置无效');
  const iv = aesKey.subarray(0, 16);
  let decrypted: Buffer;
  try {
    const decipher = createDecipheriv('aes-256-cbc', aesKey, iv);
    decipher.setAutoPadding(false);
    decrypted = Buffer.concat([decipher.update(Buffer.from(encryptedBase64, 'base64')), decipher.final()]);
  } catch {
    fail('UNAUTHORIZED', '企业微信消息解密失败');
  }
  const pad = decrypted.at(-1) ?? 0;
  if (pad < 1 || pad > 32 || pad > decrypted.length) fail('UNAUTHORIZED', '企业微信消息填充无效');
  for (let i = decrypted.length - pad; i < decrypted.length; i += 1) {
    if (decrypted[i] !== pad) fail('UNAUTHORIZED', '企业微信消息填充字节校验失败');
  }
  const unpadded = decrypted.subarray(0, decrypted.length - pad);
  if (unpadded.length < 20) fail('UNAUTHORIZED', '企业微信明文消息结构不完整');
  const msgLen = unpadded.readUInt32BE(16);
  const msgEnd = 20 + msgLen;
  if (msgEnd > unpadded.length) fail('UNAUTHORIZED', '企业微信明文长度字段越界');
  const message = unpadded.subarray(20, msgEnd).toString('utf8');
  const receiveId = unpadded.subarray(msgEnd).toString('utf8');
  if (expectedCorpId && receiveId && receiveId !== expectedCorpId) {
    fail('FORBIDDEN', '企业微信 CorpID 校验不匹配');
  }
  return message;
}

function extractXmlTag(xml: string, tag: string): string | undefined {
  const cdataRe = new RegExp(`<${tag}><!\\[CDATA\\[([\\s\\S]*?)\\]\\]></${tag}>`);
  const cdataMatch = cdataRe.exec(xml);
  if (cdataMatch?.[1] !== undefined) return cdataMatch[1];
  const plainRe = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`);
  const plainMatch = plainRe.exec(xml);
  return plainMatch?.[1];
}

function handleWecomInbound(
  config: S.ImChannelConfig,
  secrets: ImChannelSecrets,
  req: ImInboundRequest,
): ImInboundResult {
  const token = secrets.token?.trim();
  const encodingAesKey = secrets.encodingAesKey?.trim();
  if (!token || !encodingAesKey) fail('UNAUTHORIZED', '企业微信渠道缺少 Token 或 EncodingAESKey 配置');

  const msgSignature = req.query.msg_signature?.trim() ?? '';
  const timestamp = req.query.timestamp?.trim() ?? '';
  const nonce = req.query.nonce?.trim() ?? '';
  if (!msgSignature || !timestamp || !nonce) fail('UNAUTHORIZED', '企业微信回调缺少签名查询参数');

  if (req.method === 'GET') {
    const echostr = req.query.echostr ?? '';
    if (!echostr) fail('INVALID_INPUT', '企业微信校验请求缺少 echostr 参数');
    if (!verifyWecomSignature({ token, timestamp, nonce, encrypted: echostr, msgSignature, nowMs: req.nowMs })) {
      fail('UNAUTHORIZED', '企业微信 URL 校验签名失败');
    }
    const plain = decryptWecomPayload(encodingAesKey, echostr, config.corpId?.trim());
    return { kind: 'challenge', status: 200, body: plain, contentType: 'text/plain; charset=utf-8' };
  }

  const encrypted = extractXmlTag(req.rawBody, 'Encrypt');
  if (!encrypted) fail('INVALID_INPUT', '企业微信 XML 回调缺少 Encrypt 节点');
  if (!verifyWecomSignature({ token, timestamp, nonce, encrypted, msgSignature, nowMs: req.nowMs })) {
    fail('UNAUTHORIZED', '企业微信消息签名校验失败');
  }
  const plainXml = decryptWecomPayload(encodingAesKey, encrypted, config.corpId?.trim());
  const msgType = extractXmlTag(plainXml, 'MsgType')?.trim().toLowerCase();
  if (msgType !== 'text') return { kind: 'ignore', reason: `non_text_msg:${msgType ?? ''}` };
  const text = cleanInboundText(extractXmlTag(plainXml, 'Content') ?? '');
  if (!text) return { kind: 'ignore', reason: 'blank_text' };
  const fromUser = extractXmlTag(plainXml, 'FromUserName')?.trim() ?? '';
  const msgId = extractXmlTag(plainXml, 'MsgId')?.trim() ?? `${fromUser}:${timestamp}:${nonce}`;
  const agentId = extractXmlTag(plainXml, 'AgentID')?.trim() ?? config.agentId?.trim();
  if (!fromUser) return { kind: 'ignore', reason: 'missing_from_user' };
  return {
    kind: 'message',
    eventId: msgId,
    text,
    userId: fromUser,
    channelId: fromUser,
    replyContext: { platform: 'wecom', toUser: fromUser, agentId },
  };
}

// ── DingTalk ──────────────────────────────────────────────────────────────────

export function verifyDingtalkSignature(input: {
  timestamp: string;
  sign: string;
  appSecret: string;
  nowMs?: number | undefined;
}): boolean {
  const tsNum = Number(input.timestamp);
  if (!Number.isFinite(tsNum)) return false;
  const now = input.nowMs ?? Date.now();
  if (Math.abs(now - tsNum) > DINGTALK_MAX_SKEW_MS) return false;
  const expected = createHmac('sha256', input.appSecret)
    .update(`${input.timestamp}\n${input.appSecret}`, 'utf8')
    .digest('base64');
  return safeEqualUtf8(expected, input.sign);
}

export function assertDingtalkWebhookUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    fail('INVALID_URL', '钉钉 sessionWebhook 地址格式无效');
  }
  if (url.protocol !== 'https:' || url.username || url.password) {
    fail('INVALID_URL', '钉钉 sessionWebhook 必须是无认证信息的 HTTPS 地址');
  }
  const host = url.hostname.toLowerCase();
  if (host !== 'dingtalk.com' && !host.endsWith('.dingtalk.com')) {
    fail('FORBIDDEN', '钉钉 sessionWebhook 域名必须属于 *.dingtalk.com');
  }
  return url;
}

function handleDingtalkInbound(secrets: ImChannelSecrets, req: ImInboundRequest): ImInboundResult {
  if (req.method !== 'POST') fail('INVALID_INPUT', '钉钉回调仅支持 POST 请求');
  const appSecret = secrets.appSecret?.trim();
  if (!appSecret) fail('UNAUTHORIZED', '钉钉渠道缺少 AppSecret 配置');
  const timestamp = headerCI(req.headers, 'timestamp');
  const sign = headerCI(req.headers, 'sign');
  if (!timestamp || !sign) fail('UNAUTHORIZED', '钉钉回调缺少 timestamp 或 sign 请求头');
  if (!verifyDingtalkSignature({ timestamp, sign, appSecret, nowMs: req.nowMs })) {
    fail('UNAUTHORIZED', '钉钉回调签名校验失败或时间戳已过期');
  }
  const body = parseJsonObject(req.rawBody);
  const msgtype = readString(body, 'msgtype') ?? 'text';
  if (msgtype !== 'text') return { kind: 'ignore', reason: `non_text:${msgtype}` };
  const textObj = readNestedRecord(body, 'text');
  const text = cleanInboundText((textObj ? readString(textObj, 'content') : undefined) ?? '');
  if (!text) return { kind: 'ignore', reason: 'blank_text' };
  const sessionWebhook = readString(body, 'sessionWebhook')?.trim();
  if (!sessionWebhook) return { kind: 'ignore', reason: 'missing_session_webhook' };
  assertDingtalkWebhookUrl(sessionWebhook);
  const eventId =
    readString(body, 'msgId') ??
    `${timestamp}:${new Bun.CryptoHasher('sha256').update(req.rawBody).digest('hex').slice(0, 16)}`;
  const userId = readString(body, 'senderStaffId') ?? readString(body, 'senderId') ?? 'unknown';
  const channelId = readString(body, 'conversationId') ?? userId;
  return {
    kind: 'message',
    eventId,
    text,
    userId,
    channelId,
    replyContext: { platform: 'dingtalk', sessionWebhook },
  };
}

// ── Slack ─────────────────────────────────────────────────────────────────────

export function verifySlackSignature(input: {
  timestamp: string;
  signature: string;
  signingSecret: string;
  rawBody: string;
  nowMs?: number | undefined;
}): boolean {
  const tsNum = Number(input.timestamp);
  if (!Number.isFinite(tsNum)) return false;
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  if (Math.abs(nowSec - tsNum) > SLACK_MAX_SKEW_SEC) return false;
  const expected = `v0=${createHmac('sha256', input.signingSecret).update(`v0:${input.timestamp}:${input.rawBody}`, 'utf8').digest('hex')}`;
  return safeEqualUtf8(expected, input.signature);
}

function handleSlackInbound(
  config: S.ImChannelConfig,
  secrets: ImChannelSecrets,
  req: ImInboundRequest,
): ImInboundResult {
  if (req.method !== 'POST') fail('INVALID_INPUT', 'Slack 回调仅支持 POST 请求');
  const signingSecret = secrets.signingSecret?.trim();
  if (!signingSecret) fail('UNAUTHORIZED', 'Slack 渠道缺少 Signing Secret 配置');
  const timestamp = headerCI(req.headers, 'x-slack-request-timestamp');
  const signature = headerCI(req.headers, 'x-slack-signature');
  if (!timestamp || !signature) fail('UNAUTHORIZED', 'Slack 回调缺少签名请求头');
  if (!verifySlackSignature({ timestamp, signature, signingSecret, rawBody: req.rawBody, nowMs: req.nowMs })) {
    fail('UNAUTHORIZED', 'Slack 回调签名校验失败或时间戳已过期');
  }
  const body = parseJsonObject(req.rawBody);
  const type = readString(body, 'type');
  if (type === 'url_verification') {
    const challenge = readString(body, 'challenge') ?? '';
    return {
      kind: 'challenge',
      status: 200,
      body: JSON.stringify({ challenge }),
      contentType: 'application/json; charset=utf-8',
    };
  }
  if (type !== 'event_callback') return { kind: 'ignore', reason: `unsupported_type:${type ?? ''}` };
  const event = readNestedRecord(body, 'event');
  if (!event) return { kind: 'ignore', reason: 'missing_event' };
  const eventType = readString(event, 'type');
  if (eventType !== 'app_mention' && eventType !== 'message') {
    return { kind: 'ignore', reason: `unsupported_event:${eventType ?? ''}` };
  }
  if (readString(event, 'bot_id') || readString(event, 'subtype') === 'bot_message') {
    return { kind: 'ignore', reason: 'bot_message' };
  }
  const userId = readString(event, 'user');
  if (!userId || (config.botUserId && userId === config.botUserId)) {
    return { kind: 'ignore', reason: 'self_or_missing_user' };
  }
  const text = cleanInboundText(readString(event, 'text') ?? '');
  if (!text) return { kind: 'ignore', reason: 'blank_text' };
  const channel = readString(event, 'channel') ?? '';
  if (!channel) return { kind: 'ignore', reason: 'missing_channel' };
  const threadTs = readString(event, 'thread_ts') ?? readString(event, 'ts');
  const eventId = readString(body, 'event_id') ?? `${channel}:${readString(event, 'ts') ?? timestamp}`;
  return {
    kind: 'message',
    eventId,
    text,
    userId,
    channelId: channel,
    threadId: threadTs,
    replyContext: { platform: 'slack', channel, threadTs },
  };
}

export function parseImInboundRequest(
  platform: S.ImPlatform,
  config: S.ImChannelConfig,
  secrets: ImChannelSecrets,
  req: ImInboundRequest,
): ImInboundResult {
  switch (platform) {
    case 'feishu':
      return handleFeishuInbound(secrets, req);
    case 'wecom':
      return handleWecomInbound(config, secrets, req);
    case 'dingtalk':
      return handleDingtalkInbound(secrets, req);
    case 'slack':
      return handleSlackInbound(config, secrets, req);
  }
}

// ── Outbound Delivery & Connection Test ───────────────────────────────────────

async function guardedFetch(url: string, init: RequestInit, guard: ImEndpointGuardOptions): Promise<Response> {
  if (guard.assertEndpoint) {
    await guard.assertEndpoint(url);
  } else {
    await assertServerEndpoint(url, {
      nodeEnv: guard.nodeEnv,
      allowlist: guard.allowlist,
      allowDevLocal: false,
    });
  }
  const fn = guard.fetchImpl ?? fetch;
  return fn(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS) });
}

export async function sendImReply(input: {
  config: S.ImChannelConfig;
  secrets: ImChannelSecrets;
  replyContext: ImReplyContext;
  text: string;
  guard: ImEndpointGuardOptions;
}): Promise<void> {
  const { config, secrets, replyContext, text, guard } = input;
  const content = text.trim() || '（空回复）';
  if (replyContext.platform === 'feishu') {
    const base = stripBaseUrl(config.baseUrl, FEISHU_DEFAULT_BASE);
    if (!config.appId || !secrets.appSecret) fail('INVALID_INPUT', '飞书回复缺少 App ID 或 App Secret');
    const tokRes = await guardedFetch(
      `${base}/open-apis/auth/v3/tenant_access_token/internal`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ app_id: config.appId, app_secret: secrets.appSecret }),
      },
      guard,
    );
    const tokJson: unknown = await tokRes.json().catch(() => null);
    const tenantToken =
      isRecord(tokJson) && tokJson.code === 0 ? readString(tokJson, 'tenant_access_token') : undefined;
    if (!tokRes.ok || !tenantToken) fail('SERVICE_UNAVAILABLE', '获取飞书 tenant_access_token 失败');
    const replyUrl = `${base}/open-apis/im/v1/messages/${encodeURIComponent(replyContext.messageId)}/reply`;
    const repRes = await guardedFetch(
      replyUrl,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${tenantToken}` },
        body: JSON.stringify({ msg_type: 'text', content: JSON.stringify({ text: content }) }),
      },
      guard,
    );
    if (!repRes.ok) fail('SERVICE_UNAVAILABLE', `飞书消息回复失败（HTTP ${repRes.status}）`);
    return;
  }

  if (replyContext.platform === 'wecom') {
    const base = stripBaseUrl(config.baseUrl, WECOM_DEFAULT_BASE);
    if (!config.corpId || !secrets.corpSecret) fail('INVALID_INPUT', '企业微信回复缺少 CorpID 或 CorpSecret');
    const tokUrl = `${base}/cgi-bin/gettoken?corpid=${encodeURIComponent(config.corpId)}&corpsecret=${encodeURIComponent(secrets.corpSecret)}`;
    const tokRes = await guardedFetch(tokUrl, { method: 'GET' }, guard);
    const tokJson: unknown = await tokRes.json().catch(() => null);
    const accessToken = isRecord(tokJson) && tokJson.errcode === 0 ? readString(tokJson, 'access_token') : undefined;
    if (!tokRes.ok || !accessToken) fail('SERVICE_UNAVAILABLE', '获取企业微信 access_token 失败');
    const agentIdNum = Number(replyContext.agentId ?? config.agentId);
    const sendUrl = `${base}/cgi-bin/message/send?access_token=${encodeURIComponent(accessToken)}`;
    const repRes = await guardedFetch(
      sendUrl,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          touser: replyContext.toUser,
          msgtype: 'text',
          ...(Number.isFinite(agentIdNum) ? { agentid: agentIdNum } : {}),
          text: { content },
        }),
      },
      guard,
    );
    if (!repRes.ok) fail('SERVICE_UNAVAILABLE', `企业微信消息发送失败（HTTP ${repRes.status}）`);
    return;
  }

  if (replyContext.platform === 'dingtalk') {
    assertDingtalkWebhookUrl(replyContext.sessionWebhook);
    const repRes = await guardedFetch(
      replyContext.sessionWebhook,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ msgtype: 'text', text: { content } }),
      },
      guard,
    );
    if (!repRes.ok) fail('SERVICE_UNAVAILABLE', `钉钉消息回复失败（HTTP ${repRes.status}）`);
    return;
  }

  const base = stripBaseUrl(config.baseUrl, SLACK_DEFAULT_BASE);
  if (!secrets.botToken) fail('INVALID_INPUT', 'Slack 回复缺少 Bot Token');
  const repRes = await guardedFetch(
    `${base}/api/chat.postMessage`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${secrets.botToken}` },
      body: JSON.stringify({
        channel: replyContext.channel,
        text: content,
        ...(replyContext.threadTs ? { thread_ts: replyContext.threadTs } : {}),
      }),
    },
    guard,
  );
  if (!repRes.ok) fail('SERVICE_UNAVAILABLE', `Slack 消息发送失败（HTTP ${repRes.status}）`);
}

export async function testImChannelConnection(input: {
  platform: S.ImPlatform;
  config: S.ImChannelConfig;
  secrets: ImChannelSecrets;
  guard: ImEndpointGuardOptions;
}): Promise<S.ImChannelTestResult> {
  const started = Date.now();
  const { platform, config, secrets, guard } = input;
  const finish = (ok: boolean, message: string): S.ImChannelTestResult => ({
    ok,
    message,
    latencyMs: Math.max(0, Date.now() - started),
  });

  if (platform === 'feishu') {
    if (!config.appId?.trim() || !secrets.appSecret?.trim()) {
      return finish(false, '缺少飞书 App ID 或 App Secret');
    }
    const base = stripBaseUrl(config.baseUrl, FEISHU_DEFAULT_BASE);
    try {
      const res = await guardedFetch(
        `${base}/open-apis/auth/v3/tenant_access_token/internal`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ app_id: config.appId.trim(), app_secret: secrets.appSecret.trim() }),
        },
        guard,
      );
      const data: unknown = await res.json().catch(() => null);
      if (res.ok && isRecord(data) && data.code === 0) return finish(true, '飞书凭证连通性校验通过');
      const code = isRecord(data) && typeof data.code === 'number' ? data.code : res.status;
      return finish(false, `飞书凭证校验失败（错误码 ${code}）`);
    } catch (err) {
      return finish(false, err instanceof Error ? err.message : '飞书接口请求失败');
    }
  }

  if (platform === 'wecom') {
    if (!config.corpId?.trim() || !secrets.corpSecret?.trim()) {
      return finish(false, '缺少企业微信 CorpID 或 CorpSecret');
    }
    if (secrets.encodingAesKey && Buffer.from(`${secrets.encodingAesKey.trim()}=`, 'base64').length !== 32) {
      return finish(false, '企业微信 EncodingAESKey 格式无效（解码后须为 32 字节）');
    }
    const base = stripBaseUrl(config.baseUrl, WECOM_DEFAULT_BASE);
    try {
      const url = `${base}/cgi-bin/gettoken?corpid=${encodeURIComponent(config.corpId.trim())}&corpsecret=${encodeURIComponent(secrets.corpSecret.trim())}`;
      const res = await guardedFetch(url, { method: 'GET' }, guard);
      const data: unknown = await res.json().catch(() => null);
      if (res.ok && isRecord(data) && data.errcode === 0) return finish(true, '企业微信凭证连通性校验通过');
      const errcode = isRecord(data) && typeof data.errcode === 'number' ? data.errcode : res.status;
      return finish(false, `企业微信凭证校验失败（错误码 ${errcode}）`);
    } catch (err) {
      return finish(false, err instanceof Error ? err.message : '企业微信接口请求失败');
    }
  }

  if (platform === 'slack') {
    if (!secrets.botToken?.trim()) return finish(false, '缺少 Slack Bot Token');
    if (!secrets.signingSecret?.trim()) return finish(false, '缺少 Slack Signing Secret');
    const base = stripBaseUrl(config.baseUrl, SLACK_DEFAULT_BASE);
    try {
      const res = await guardedFetch(
        `${base}/api/auth.test`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${secrets.botToken.trim()}` },
        },
        guard,
      );
      const data: unknown = await res.json().catch(() => null);
      if (res.ok && isRecord(data) && data.ok === true) return finish(true, 'Slack Bot 凭证连通性校验通过');
      const errMsg = isRecord(data) && typeof data.error === 'string' ? data.error : `HTTP ${res.status}`;
      return finish(false, `Slack 凭证校验失败（${errMsg}）`);
    } catch (err) {
      return finish(false, err instanceof Error ? err.message : 'Slack 接口请求失败');
    }
  }

  // dingtalk
  const appSecret = secrets.appSecret?.trim();
  if (!appSecret || appSecret.length < 8) {
    return finish(false, '缺少有效的钉钉 AppSecret（长度须不少于 8 位）');
  }
  if (config.baseUrl?.trim()) {
    try {
      assertDingtalkWebhookUrl(config.baseUrl.trim());
      if (guard.assertEndpoint) await guard.assertEndpoint(config.baseUrl.trim());
      else {
        await assertServerEndpoint(config.baseUrl.trim(), {
          nodeEnv: guard.nodeEnv,
          allowlist: guard.allowlist,
          allowDevLocal: false,
        });
      }
    } catch (err) {
      return finish(false, err instanceof Error ? err.message : '钉钉回调端点地址校验失败');
    }
  }
  return finish(true, '钉钉签名密钥与端点格式校验通过');
}
