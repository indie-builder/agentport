import * as S from '@agentport/shared';
import { fileTypeFromBuffer } from 'file-type';
import { z } from 'zod';

import { fail } from './errors.js';

type KnowledgeAudioFormat = 'mp3' | 'wav' | 'm4a' | 'flac' | 'ogg';
const AUDIO_MAX_BYTES = 25_000_000;
const AUDIO_MIMES: Record<KnowledgeAudioFormat, readonly [string, ...string[]]> = {
  mp3: ['audio/mpeg', 'audio/mp3'],
  wav: ['audio/wav', 'audio/x-wav', 'audio/wave'],
  m4a: ['audio/mp4', 'audio/x-m4a', 'audio/m4a'],
  flac: ['audio/flac', 'audio/x-flac'],
  ogg: ['audio/ogg', 'application/ogg'],
};
const MIME_TO_AUDIO = new Map<string, KnowledgeAudioFormat>(
  (Object.entries(AUDIO_MIMES) as Array<[KnowledgeAudioFormat, readonly string[]]>).flatMap(([f, ms]) =>
    ms.map((m) => [m, f] as const),
  ),
);
const AUDIO_SUFFIX = new Set('mp3,wav,m4a,flac,ogg,oga,opus,spx,aac,m4b,wma,amr,weba,aiff,aif,mp2,mpga,mka'.split(','));
const normMime = (m: string) => m.split(';')[0]?.trim().toLowerCase() ?? '';
const isAudioMime = (m: string) => m.startsWith('audio/') || m === 'application/ogg';

export async function inspectKnowledgeAudio(input: {
  data: Uint8Array;
  filename: string;
  mimeType: string;
}): Promise<{ format: KnowledgeAudioFormat; mimeType: string } | null> {
  const { data } = input;
  const declaredMime = normMime(input.mimeType);
  const base = input.filename.split(/[\\/]/).pop() ?? '';
  const suffix = /.+\.([^.]+)$/.exec(base)?.[1]?.toLowerCase() ?? '';
  const declaredAudio = isAudioMime(declaredMime) || AUDIO_SUFFIX.has(suffix);
  const checkSize = () => {
    if (data.length > AUDIO_MAX_BYTES) fail('PAYLOAD_TOO_LARGE', `音频文件超过 ${AUDIO_MAX_BYTES} 字节上限`);
  };
  if (!data.length) return declaredAudio ? fail('INVALID_INPUT', '音频文件为空') : null;
  if (declaredAudio) checkSize();
  const detected = await fileTypeFromBuffer(data);
  if (!detected) return declaredAudio ? fail('UNSUPPORTED_MEDIA_TYPE', '内容不是可识别的音频格式') : null;
  const format: KnowledgeAudioFormat | null =
    detected.ext in AUDIO_MIMES
      ? (detected.ext as KnowledgeAudioFormat)
      : ['oga', 'opus', 'spx'].includes(detected.ext) && detected.mime.startsWith('audio/ogg')
        ? 'ogg'
        : null;
  if (!format) {
    if (isAudioMime(detected.mime)) {
      checkSize();
      fail('UNSUPPORTED_MEDIA_TYPE', `不支持的音频格式: ${detected.ext}`);
    }
    return declaredAudio ? fail('INVALID_INPUT', `声明为音频，实际识别为 ${detected.mime}`) : null;
  }
  checkSize();
  if (declaredMime && declaredMime !== 'application/octet-stream' && MIME_TO_AUDIO.get(declaredMime) !== format)
    fail('INVALID_INPUT', `MIME ${declaredMime} 与实际音频格式 ${format} 不一致`);
  if (suffix && suffix !== format) fail('INVALID_INPUT', `后缀 .${suffix} 与实际音频格式 ${format} 不一致`);
  return { format, mimeType: AUDIO_MIMES[format][0] };
}

const IMAGE_SEARCH_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export async function inspectKnowledgeImage(
  data: Uint8Array,
  maxBytes = 10 * 1024 * 1024,
): Promise<{ mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; ext: string }> {
  if (!data.length) fail('INVALID_INPUT', '图片文件为空');
  if (data.length > maxBytes) fail('PAYLOAD_TOO_LARGE', `图片文件超过 ${Math.round(maxBytes / (1024 * 1024))}MiB 上限`);
  const detected = await fileTypeFromBuffer(data);
  if (!detected || !IMAGE_SEARCH_MIMES.has(detected.mime))
    fail('INVALID_INPUT', '图片内容无法识别或不受支持，仅支持 PNG、JPEG、GIF、WebP');
  return {
    mimeType: detected.mime as 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp',
    ext: detected.ext,
  };
}

/** endpointUrl 是完整最终 URL（ASR）或基础端点 URL（embedding/rerank）。 */
export interface AsrProfile {
  endpointUrl: string;
  model: string;
  apiKey?: string;
}
type EmbeddingProfile = AsrProfile & {
  dimensions: typeof S.KNOWLEDGE_EMBEDDING_DIMENSIONS;
  embeddingProtocol?: S.KnowledgeEmbeddingProtocol;
  imageInputEnabled?: boolean;
};
type FailureKind = 'auth' | 'rate_limit' | 'timeout' | 'bad_response' | 'unavailable';
export class KnowledgeModelError extends Error {
  constructor(
    readonly kind: FailureKind,
    message: string,
  ) {
    super(message);
    this.name = 'KnowledgeModelError';
  }
}
const badResponse = (msg: string) => new KnowledgeModelError('bad_response', msg);
const classifyStatus = (s: number): FailureKind =>
  s === 401 || s === 403 ? 'auth' : s === 429 ? 'rate_limit' : s === 408 || s >= 500 ? 'unavailable' : 'bad_response';

async function postModel<T>(
  url: string,
  body: NonNullable<RequestInit['body']>,
  headers: Record<string, string>,
  timeoutMs: number,
  schema: z.ZodType<T>,
  label: string,
  signal?: AbortSignal,
): Promise<T> {
  const timeout = AbortSignal.timeout(timeoutMs);
  let text: string;
  try {
    const res = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      headers,
      body,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!res.ok) {
      const excerpt = (await res.text().catch(() => '')).slice(0, 200).replace(/\s+/g, ' ');
      throw new KnowledgeModelError(classifyStatus(res.status), `HTTP ${res.status}: ${excerpt}`);
    }
    text = await res.text();
  } catch (err) {
    if (err instanceof KnowledgeModelError || signal?.aborted) throw err;
    if (timeout.aborted) throw new KnowledgeModelError('timeout', `请求超时: ${url}`);
    if (err instanceof Error && (err as Error & { code?: unknown }).code === 'UnexpectedRedirect')
      throw badResponse(`端点返回重定向: ${url}`);
    throw new KnowledgeModelError('unavailable', `无法连接模型端点: ${url}`);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw badResponse('响应不是合法 JSON');
  }
  const parsed = schema.safeParse(payload);
  if (!parsed.success) throw badResponse(`${label} 响应不合法: ${parsed.error.issues[0]?.message ?? 'unknown'}`);
  return parsed.data;
}
const postJson = <T>(
  p: AsrProfile,
  ep: string,
  body: Record<string, unknown>,
  schema: z.ZodType<T>,
  signal?: AbortSignal,
) =>
  postModel(
    `${p.endpointUrl.replace(/\/$/, '')}/${ep}`,
    JSON.stringify({ model: p.model, ...body }),
    { 'content-type': 'application/json', ...(p.apiKey && { authorization: `Bearer ${p.apiKey}` }) },
    30_000,
    schema,
    ep,
    signal,
  );

function indexGuard(count: number) {
  const seen = new Set<number>();
  return (index: number) => {
    if (!Number.isInteger(index) || index < 0 || index >= count)
      throw badResponse(`响应 index ${index} 超出输入范围 0..${count - 1}`);
    if (seen.has(index)) throw badResponse(`响应 index ${index} 重复`);
    seen.add(index);
  };
}
const num = () => z.number().finite();
const embeddingSchema = z.object({ data: z.array(z.object({ index: num().optional(), embedding: z.array(num()) })) });
const cohereSchema = z.object({ embeddings: z.object({ float: z.array(z.array(num())) }) });
const rerankSchema = z.object({
  results: z.array(z.object({ index: num(), relevance_score: num().optional(), score: num().optional() })),
});
const transcriptSchema = z.object({
  text: z.string(),
  duration: num().nonnegative().optional(),
  segments: z.array(z.object({ start: num().nonnegative(), end: num().nonnegative(), text: z.string() })).optional(),
});
const isCohere = (p: EmbeddingProfile) => p.embeddingProtocol === S.knowledgeEmbeddingProtocolSchema.enum.cohere_v2;
const assertLen = (label: string, got: number, want: number) => {
  if (got !== want) throw badResponse(`${label} 返回 ${got} 条，期望 ${want}`);
};
const assertDim = (label: string, idx: number, got: number, want: number) => {
  if (got !== want) throw badResponse(`${label}[${idx}] 维度 ${got}，期望 ${want}`);
};

async function cohereEmbed(p: EmbeddingProfile, body: Record<string, unknown>, count: number, signal?: AbortSignal) {
  const vectors = (
    await postJson(
      p,
      'embed',
      { embedding_types: ['float'], output_dimension: p.dimensions, ...body },
      cohereSchema,
      signal,
    )
  ).embeddings.float;
  assertLen('embed', vectors.length, count);
  for (const [i, v] of vectors.entries()) assertDim('embed', i, v.length, p.dimensions);
  return vectors;
}
export async function embedTexts(
  profile: EmbeddingProfile,
  texts: string[],
  signal?: AbortSignal,
  inputType: 'search_document' | 'search_query' = 'search_document',
): Promise<number[][]> {
  if (!texts.length) return [];
  if (isCohere(profile)) return cohereEmbed(profile, { texts, input_type: inputType }, texts.length, signal);
  const { data } = await postJson(profile, 'embeddings', { input: texts }, embeddingSchema, signal);
  assertLen('embeddings', data.length, texts.length);
  const check = indexGuard(texts.length);
  const vectors: number[][] = Array.from({ length: texts.length });
  for (const [pos, entry] of data.entries()) {
    const idx = entry.index ?? pos;
    check(idx);
    assertDim('embeddings', idx, entry.embedding.length, profile.dimensions);
    vectors[idx] = entry.embedding;
  }
  return vectors;
}
export async function embedImages(
  profile: EmbeddingProfile,
  images: { mimeType: string; dataBase64: string }[],
  signal?: AbortSignal,
): Promise<number[][]> {
  if (!images.length) return [];
  if (!isCohere(profile) || !profile.imageInputEnabled)
    throw badResponse('当前 embedding profile 不支持图片向量（需要 cohere_v2 且开启图片输入）');
  return cohereEmbed(
    profile,
    { images: images.map((i) => `data:${i.mimeType};base64,${i.dataBase64}`), input_type: 'image' },
    images.length,
    signal,
  );
}
export async function rerankDocuments(profile: AsrProfile, query: string, documents: string[], signal?: AbortSignal) {
  if (!documents.length) return [];
  const { results } = await postJson(profile, 'rerank', { query, documents }, rerankSchema, signal);
  assertLen('rerank', results.length, documents.length);
  const check = indexGuard(documents.length);
  return results.map((e) => {
    check(e.index);
    const score = e.relevance_score ?? e.score;
    if (score === undefined) throw badResponse(`rerank 结果缺少 index ${e.index} 的分数`);
    return { index: e.index, score };
  });
}

const toMs = (seconds: number, label: string) => {
  const ms = Math.round(seconds * 1000);
  if (!Number.isSafeInteger(ms)) throw badResponse(`${label} 超出可安全表示的毫秒范围`);
  return ms;
};

/** 构造一段最小合法的 16-bit 单声道静音 PCM WAV，用于 ASR 模型端点在线连通性探测。 */
export function buildSilentWav(durationMs = 100, sampleRate = 16_000): Uint8Array {
  const safeRate = Math.max(8_000, Math.min(48_000, Math.round(sampleRate)));
  const samples = Math.max(1, Math.round((safeRate * Math.max(10, durationMs)) / 1000));
  const dataBytes = samples * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const out = new Uint8Array(buf);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) out[offset + i] = text.charCodeAt(i);
  };
  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, safeRate, true);
  view.setUint32(28, safeRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);
  return out;
}

export async function transcribeAudio(
  profile: AsrProfile,
  input: { data: Uint8Array; filename: string; mimeType: string },
  signal?: AbortSignal,
) {
  const format = MIME_TO_AUDIO.get(normMime(input.mimeType));
  if (!format) fail('UNSUPPORTED_MEDIA_TYPE', `不支持的音频 MIME: ${input.mimeType}`);
  const bytes =
    input.data.buffer instanceof ArrayBuffer
      ? new Uint8Array(input.data.buffer, input.data.byteOffset, input.data.byteLength)
      : new Uint8Array(input.data);
  const stem =
    (input.filename.split(/[\\/]/).pop() ?? '')
      .replace(/[\p{Cc}"]/gu, '')
      .trim()
      .replace(/\.[^.]*$/, '') || 'audio';
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: AUDIO_MIMES[format][0] }), `${stem}.${format}`);
  form.append('model', profile.model);
  form.append('response_format', 'verbose_json');
  form.append('timestamp_granularities[]', 'segment');
  const data = await postModel(
    profile.endpointUrl,
    form,
    profile.apiKey ? { authorization: `Bearer ${profile.apiKey}` } : {},
    300_000,
    transcriptSchema,
    '转录',
    signal,
  );
  let prevStart: number | undefined;
  const segments = (data.segments ?? []).map((seg, i) => {
    if (seg.end < seg.start) throw badResponse(`segments[${i}] 的 end 小于 start`);
    if (prevStart !== undefined && seg.start < prevStart) throw badResponse(`segments[${i}] 的 start 早于前一段`);
    prevStart = seg.start;
    return {
      text: seg.text,
      timeFromMs: toMs(seg.start, `segments[${i}].start`),
      timeToMs: toMs(seg.end, `segments[${i}].end`),
    };
  });
  return {
    text: data.text,
    durationMs: data.duration === undefined ? null : toMs(data.duration, 'duration'),
    segments,
  };
}
