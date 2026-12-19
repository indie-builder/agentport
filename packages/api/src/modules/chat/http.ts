import {
  cleanupExpiredStagedAttachments,
  decryptSecrets,
  fail,
  KnowledgeModelError,
  stageAttachmentStream,
  statConversationAttachment,
  transcribeAudio,
} from '@agentport/core';
import { assertServerEndpoint } from '@agentport/core/net-guard';
import { repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { and, asc, eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { z } from 'zod';

import { authorize, requireUser } from '../../http/access.js';
import { requestBodyLimit } from '../../http/body-limit.js';
import * as H from '../../http/context.js';
import { access } from '../../http/middleware.js';
import * as O from '../../lib/outputs.js';
import { authorizeRun } from '../runs/access.js';
import { sseUnavail, streamRunSse } from '../runs/stream.js';
import * as A from './access.js';

const idStr = z.string().min(1);
const runReq = z.object({ params: z.object({ runId: idStr }) });
const outputReq = z.object({
  params: z.object({ id: S.outputOwnerIdSchema, runId: S.outputOwnerIdSchema }),
  query: z.object({ path: S.outputPathSchema }),
});
const attachReq = z.object({ params: z.object({ id: idStr, attachmentId: idStr }) });
const TRANSCRIPTION_MAX_FILE_BYTES = 25 * 1024 * 1024;
const TRANSCRIPTION_BODY_LIMIT = 26 * 1024 * 1024;
const EXT_AUDIO_MIME: Record<string, string> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  webm: 'audio/webm',
};
const webmTranscriptSchema = z.object({
  text: z.string(),
  duration: z.number().finite().nonnegative().optional(),
  segments: z
    .array(
      z.object({ start: z.number().finite().nonnegative(), end: z.number().finite().nonnegative(), text: z.string() }),
    )
    .optional(),
});

function resolveAudioMime(declaredType: string, filename: string): string {
  const base = declaredType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (base && base !== 'application/octet-stream') return base;
  const ext = filename.split('.').pop()?.toLowerCase() ?? '';
  return EXT_AUDIO_MIME[ext] ?? base;
}

function mapTranscriptionSegments(
  fullText: string,
  segments: readonly { text: string; timeFromMs: number; timeToMs: number }[],
) {
  let cursor = 0;
  return segments.map((seg) => {
    const trimmed = seg.text.trim();
    const idx = trimmed ? fullText.indexOf(trimmed, cursor) : -1;
    const startOffset = idx >= 0 ? idx : cursor;
    const endOffset = idx >= 0 ? idx + trimmed.length : Math.min(fullText.length, cursor + seg.text.length);
    cursor = endOffset;
    return {
      startOffset,
      endOffset,
      timeFromMs: seg.timeFromMs,
      timeToMs: seg.timeToMs,
    };
  });
}

async function readOut(c: H.HttpContext) {
  const [ctx, { params: p, query: q }] = [H.requestContext(c), H.parseRequest(c, outputReq)];
  return A.readConvOutput(ctx, await A.loadReadableConversation(ctx, p.id), p.runId, q.path);
}
async function statOut(c: H.HttpContext) {
  const [ctx, { params: p, query: q }] = [H.requestContext(c), H.parseRequest(c, outputReq)];
  return A.statConvOutput(ctx, await A.loadReadableConversation(ctx, p.id), p.runId, q.path);
}

export function registerChatHttp(app: Hono<H.HttpEnv>, deps: H.NativeHttpDependencies): void {
  const readConv = access({ kind: 'permission', permissionId: 'conversations.read' });
  const createConv = access({ kind: 'permission', permissionId: 'conversations.create' });
  const readRuns = access({ kind: 'permission', permissionId: 'runs.read' });
  app.on('POST', '/api/chat/transcriptions', requestBodyLimit(TRANSCRIPTION_BODY_LIMIT));
  app.post('/api/chat/transcriptions', createConv, async (c) => {
    const ctx = H.requestContext(c);
    requireUser(ctx);
    const contentType = c.req.header('content-type') ?? '';
    if (!contentType.toLowerCase().includes('multipart/form-data'))
      fail('UNSUPPORTED_MEDIA_TYPE', '请使用 multipart/form-data 上传音频文件');
    const form = await c.req.raw
      .formData()
      .catch(() => fail('INVALID_INPUT', '无法解析 multipart 表单数据', { path: '/file' }));
    const entry = form.get('file');
    if (!(entry instanceof File)) fail('INVALID_INPUT', '缺少 file 音频文件字段', { path: '/file' });
    if (entry.size === 0) fail('INVALID_INPUT', '上传的语音文件为空，请重新录制或选择音频文件', { path: '/file' });
    if (entry.size > TRANSCRIPTION_MAX_FILE_BYTES) fail('PAYLOAD_TOO_LARGE', '音频文件超过 25MiB 上限');
    const rawLang = form.get('language');
    const language = typeof rawLang === 'string' && rawLang.trim() ? rawLang.trim().slice(0, 32) : undefined;

    const [profile] = await ctx.db
      .select()
      .from(schema.knowledgeModelProfiles)
      .where(and(eq(schema.knowledgeModelProfiles.kind, 'asr'), eq(schema.knowledgeModelProfiles.enabled, true)))
      .orderBy(asc(schema.knowledgeModelProfiles.createdAt), asc(schema.knowledgeModelProfiles.id))
      .limit(1);
    if (!profile) {
      fail('INVALID_INPUT', '尚未配置可用的语音识别（ASR）模型，请先在模型管理中添加并启用 ASR 模型');
    }

    await assertServerEndpoint(profile.endpointUrl, {
      nodeEnv: ctx.config.NODE_ENV,
      allowlist: ctx.config.MODEL_PROVIDER_PRIVATE_HOST_ALLOWLIST,
    });
    const apiKey = profile.secretsEncrypted
      ? (await decryptSecrets(profile.secretsEncrypted, ctx.config.APP_SECRET_KEY)).apiKey
      : undefined;
    const data = new Uint8Array(await entry.arrayBuffer());
    const filename = entry.name || 'recording.ogg';
    const mimeType = resolveAudioMime(entry.type, filename);

    try {
      if (mimeType === 'audio/webm') {
        const upstreamForm = new FormData();
        upstreamForm.append('file', new Blob([data], { type: 'audio/webm' }), 'audio.webm');
        upstreamForm.append('model', profile.model);
        upstreamForm.append('response_format', 'verbose_json');
        upstreamForm.append('timestamp_granularities[]', 'segment');
        if (language) upstreamForm.append('language', language);
        const res = await fetch(profile.endpointUrl, {
          method: 'POST',
          headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
          body: upstreamForm,
          signal: AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(120_000)]),
          redirect: 'manual',
        });
        if (!res.ok) fail('UPSTREAM_FAILED', `语音识别服务返回 HTTP ${res.status}`);
        const parsed = webmTranscriptSchema.parse(
          await res.json().catch(() => fail('UPSTREAM_FAILED', '语音识别返回格式无效')),
        );
        const segments = mapTranscriptionSegments(
          parsed.text,
          (parsed.segments ?? []).map((s) => ({
            text: s.text,
            timeFromMs: Math.round(s.start * 1000),
            timeToMs: Math.round(s.end * 1000),
          })),
        );
        return c.json({
          text: parsed.text,
          ...(parsed.duration !== undefined && { durationMs: Math.round(parsed.duration * 1000) }),
          ...(segments.length > 0 && { segments }),
        });
      }

      const result = await transcribeAudio(
        { endpointUrl: profile.endpointUrl, model: profile.model, ...(apiKey && { apiKey }) },
        { data, filename, mimeType },
        c.req.raw.signal,
      );
      const segments = mapTranscriptionSegments(result.text, result.segments);
      return c.json({
        text: result.text,
        ...(result.durationMs !== null && { durationMs: result.durationMs }),
        ...(segments.length > 0 && { segments }),
      });
    } catch (err) {
      if (err instanceof KnowledgeModelError) fail('UPSTREAM_FAILED', err.message);
      throw err;
    }
  });
  app.on('POST', '/api/chat/attachments', requestBodyLimit(S.ATTACHMENT_LIMITS.bodyBytes));
  app.post('/api/chat/attachments', createConv, async (c) => {
    const ctx = H.requestContext(c);
    const user = requireUser(ctx);
    const contentType = c.req.header('content-type') ?? '';
    if (!contentType.toLowerCase().includes('multipart/form-data'))
      fail('UNSUPPORTED_MEDIA_TYPE', '请使用 multipart/form-data 上传附件');
    const form = await c.req.raw
      .formData()
      .catch(() => fail('INVALID_INPUT', '无法解析 multipart 表单数据', { path: '/file' }));
    const entry = form.get('file');
    if (!(entry instanceof File)) fail('INVALID_INPUT', '缺少 file 文件字段', { path: '/file' });
    const staged = await stageAttachmentStream({
      root: ctx.config.WORKSPACES_DIR,
      businessId: user.businessId,
      filename: entry.name,
      stream: entry.stream(),
      declaredMime: entry.type || undefined,
      declaredSize: entry.size,
    });
    void cleanupExpiredStagedAttachments({ root: ctx.config.WORKSPACES_DIR, businessId: user.businessId }).catch(
      () => undefined,
    );
    return c.json(
      S.stagedAttachmentResponseSchema.parse({
        attachmentId: staged.id,
        name: staged.filename,
        mediaType: staged.mimeType,
        size: staged.size,
      }),
      201,
    );
  });
  app.get('/api/chat/:runId/events', readRuns, async (c) => {
    const [ctx, { runId }] = [H.requestContext(c), H.parseRequest(c, runReq).params];
    const initialRun = await authorizeRun(ctx, runId, 'runs.read');
    const isPlat =
      ctx.principal?.kind === 'user' &&
      ctx.principal.grants.some((g) => g.permissionId === 'runs.read' && g.scope === 'platform');
    return streamRunSse(c, deps, runId, initialRun, {
      load: async () => {
        const cur = await repo.chat.getRun(ctx.db, runId);
        if (cur === null) return sseUnavail('missing');
        if (!isPlat) {
          const r = { objectId: cur.id, createdBy: cur.initiatedBy, privateContent: true };
          if (
            !(await authorize(ctx, 'runs.read', r).then(
              () => true,
              () => false,
            ))
          )
            return sseUnavail('forbidden');
        }
        return { kind: 'run' as const, run: cur };
      },
      unavailableMsg: (r) =>
        r === 'missing' ? '运行记录已不存在，已停止接收。' : '当前账户已无权读取该运行，已停止接收。',
      prefix: 'sse',
    });
  });
  app.get('/api/conversations/:id/outputs/:runId/content', readConv, async (c) => {
    const { file, data } = await readOut(c);
    const prev = O.previewText(data, file.mediaType);
    if (!prev.ok) fail(prev.code, prev.message);
    return c.json(S.outputContentSchema.parse({ file, content: prev.content }));
  });
  app.get('/api/conversations/:id/outputs/:runId/download', readConv, async (c) =>
    A.sendOutputDownload(await statOut(c)),
  );
  app.get('/api/conversations/:id/attachments/:attachmentId/download', readConv, async (c) => {
    const [ctx, { id, attachmentId }] = [H.requestContext(c), H.parseRequest(c, attachReq).params];
    const conv = await A.loadReadableConversation(ctx, id);
    const attachment = await repo.chat.findConversationAttachment(ctx.db, conv.id, attachmentId);
    const slug = attachment ? await repo.agents.findAgentSlug(ctx.db, conv.agentId) : null;
    if (!attachment || slug === null) fail('NOT_FOUND', A.ATTACHMENT_MISSING_MESSAGE);
    const opt = { root: ctx.config.WORKSPACES_DIR, slug, conversationId: conv.id, attachment };
    return A.sendAttachmentFile(() => statConversationAttachment(opt));
  });
}
