import {
  type KNOWLEDGE_EMBEDDING_DIMENSIONS,
  type KnowledgeEmbeddingProtocol,
  knowledgeEmbeddingProtocolSchema,
} from '@agentport/shared';
import { fileTypeFromBuffer } from 'file-type';
import { z } from 'zod';
import { fail } from './errors.js';

type KnowledgeAudioFormat = 'mp3' | 'wav' | 'm4a' | 'flac' | 'ogg';
const AUDIO_MAX_BYTES = 25_000_000;
const AUDIO_FORMATS: Record<KnowledgeAudioFormat, { mimeType: string; mimes: readonly string[] }> =
  {
    mp3: { mimeType: 'audio/mpeg', mimes: ['audio/mpeg', 'audio/mp3'] },
    wav: { mimeType: 'audio/wav', mimes: ['audio/wav', 'audio/x-wav', 'audio/wave'] },
    m4a: { mimeType: 'audio/mp4', mimes: ['audio/mp4', 'audio/x-m4a', 'audio/m4a'] },
    flac: { mimeType: 'audio/flac', mimes: ['audio/flac', 'audio/x-flac'] },
    ogg: { mimeType: 'audio/ogg', mimes: ['audio/ogg', 'application/ogg'] },
  };
const MIME_TO_AUDIO = new Map<string, KnowledgeAudioFormat>(
  (
    Object.entries(AUDIO_FORMATS) as Array<[KnowledgeAudioFormat, { mimes: readonly string[] }]>
  ).flatMap(([fmt, e]) => e.mimes.map((m) => [m, fmt] as const)),
);
const AUDIO_SUFFIX = new Set([
  'mp3',
  'wav',
  'm4a',
  'flac',
  'ogg',
  'oga',
  'opus',
  'spx',
  'aac',
  'm4b',
  'wma',
  'amr',
  'weba',
  'aiff',
  'aif',
  'mp2',
  'mpga',
  'mka',
]);
const normMime = (m: string) => m.split(';')[0]?.trim().toLowerCase() ?? '';

function audioFromMime(mimeType: string) {
  const format = MIME_TO_AUDIO.get(normMime(mimeType));
  return format ? { format, mimeType: AUDIO_FORMATS[format].mimeType } : null;
}

export async function inspectKnowledgeAudio(input: {
  data: Uint8Array;
  filename: string;
  mimeType: string;
}): Promise<{ format: KnowledgeAudioFormat; mimeType: string } | null> {
  const { data, filename } = input;
  const declaredMime = normMime(input.mimeType);
  const base = filename.split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  const suffix = dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
  const declaredAudio =
    declaredMime.startsWith('audio/') ||
    declaredMime === 'application/ogg' ||
    AUDIO_SUFFIX.has(suffix);
  const overLimit = data.length > AUDIO_MAX_BYTES;
  if (data.length === 0) {
    if (declaredAudio) fail('INVALID_INPUT', '音频文件为空');
    return null;
  }
  if (overLimit && declaredAudio)
    fail('PAYLOAD_TOO_LARGE', `音频文件超过 ${AUDIO_MAX_BYTES} 字节上限`);

  const recognized = await fileTypeFromBuffer(data);
  // file-type 22.3.0 只检查 FORM 魔数；AIFF/AIFC 还要求 IFF 类型字段成立。
  const aiffType = data.length >= 12 ? String.fromCharCode(...data.subarray(8, 12)) : '';
  const detected =
    recognized?.ext === 'aif' && aiffType !== 'AIFF' && aiffType !== 'AIFC' ? null : recognized;
  if (!detected) {
    if (declaredAudio) fail('UNSUPPORTED_MEDIA_TYPE', '内容不是可识别的音频格式');
    return null;
  }
  const format: KnowledgeAudioFormat | null =
    detected.ext === 'mp3' ||
    detected.ext === 'wav' ||
    detected.ext === 'm4a' ||
    detected.ext === 'flac'
      ? detected.ext
      : ['ogg', 'oga', 'opus', 'spx'].includes(detected.ext) &&
          detected.mime.startsWith('audio/ogg')
        ? 'ogg'
        : null;
  if (!format) {
    if (detected.mime.startsWith('audio/') || detected.mime === 'application/ogg') {
      if (overLimit) fail('PAYLOAD_TOO_LARGE', `音频文件超过 ${AUDIO_MAX_BYTES} 字节上限`);
      fail('UNSUPPORTED_MEDIA_TYPE', `不支持的音频格式: ${detected.ext}`);
    }
    if (declaredAudio) fail('INVALID_INPUT', `声明为音频，实际识别为 ${detected.mime}`);
    return null;
  }
  if (overLimit) fail('PAYLOAD_TOO_LARGE', `音频文件超过 ${AUDIO_MAX_BYTES} 字节上限`);
  if (
    declaredMime &&
    declaredMime !== 'application/octet-stream' &&
    MIME_TO_AUDIO.get(declaredMime) !== format
  ) {
    fail('INVALID_INPUT', `MIME ${declaredMime} 与实际音频格式 ${format} 不一致`);
  }
  if (suffix && !(suffix in AUDIO_FORMATS && suffix === format)) {
    fail('INVALID_INPUT', `后缀 .${suffix} 与实际音频格式 ${format} 不一致`);
  }
  return { format, mimeType: AUDIO_FORMATS[format].mimeType };
}

export interface EmbeddingProfile {
  endpointUrl: string;
  model: string;
  apiKey?: string;
  dimensions: typeof KNOWLEDGE_EMBEDDING_DIMENSIONS;
  embeddingProtocol?: KnowledgeEmbeddingProtocol;
  imageInputEnabled?: boolean;
}
export interface RerankProfile {
  endpointUrl: string;
  model: string;
  apiKey?: string;
}
/** endpointUrl 是完整最终 URL，不做 vendored `/v1` 或路径拼接。 */
export interface AsrProfile {
  endpointUrl: string;
  model: string;
  apiKey?: string;
}
export interface AudioTranscript {
  text: string;
  durationMs: number | null;
  segments: Array<{ text: string; timeFromMs: number; timeToMs: number }>;
}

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
  s === 401 || s === 403
    ? 'auth'
    : s === 429
      ? 'rate_limit'
      : s === 408 || s >= 500
        ? 'unavailable'
        : 'bad_response';

function classifyFetchFailure(
  err: unknown,
  url: string,
  timeout: AbortSignal,
  signal?: AbortSignal,
): never {
  if (signal?.aborted) throw err;
  if (timeout.aborted) throw new KnowledgeModelError('timeout', `请求超时: ${url}`);
  if (err instanceof Error && (err as Error & { code?: unknown }).code === 'UnexpectedRedirect') {
    throw badResponse(`端点返回重定向: ${url}`);
  }
  throw new KnowledgeModelError('unavailable', `无法连接模型端点: ${url}`);
}

async function postModel(
  url: string,
  body: NonNullable<RequestInit['body']>,
  headers: Record<string, string>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<unknown> {
  const timeout = AbortSignal.timeout(timeoutMs);
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      headers,
      body,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (err) {
    classifyFetchFailure(err, url, timeout, signal);
  }
  if (!res.ok) {
    const excerpt = (await res.text().catch(() => '')).slice(0, 200).replace(/\s+/g, ' ');
    throw new KnowledgeModelError(classifyStatus(res.status), `HTTP ${res.status}: ${excerpt}`);
  }
  let text: string;
  try {
    text = await res.text();
  } catch (err) {
    classifyFetchFailure(err, url, timeout, signal);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw badResponse('响应不是合法 JSON');
  }
}

const postJson = (url: string, body: unknown, apiKey?: string, signal?: AbortSignal) =>
  postModel(
    url,
    JSON.stringify(body),
    {
      'content-type': 'application/json',
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    },
    30_000,
    signal,
  );

function parseOrThrow<T>(schema: z.ZodType<T>, payload: unknown, label: string): T {
  const parsed = schema.safeParse(payload);
  if (!parsed.success)
    throw badResponse(`${label} 响应不合法: ${parsed.error.issues[0]?.message ?? 'unknown'}`);
  return parsed.data;
}

function indexGuard(count: number) {
  const seen = new Set<number>();
  return (index: number) => {
    if (!Number.isInteger(index) || index < 0 || index >= count) {
      throw badResponse(`响应 index ${index} 超出输入范围 0..${count - 1}`);
    }
    if (seen.has(index)) throw badResponse(`响应 index ${index} 重复`);
    seen.add(index);
  };
}

const embeddingSchema = z.object({
  data: z.array(
    z.object({ index: z.number().finite().optional(), embedding: z.array(z.number().finite()) }),
  ),
});
const cohereSchema = z.object({
  embeddings: z.object({ float: z.array(z.array(z.number().finite())) }),
});
const rerankSchema = z.object({
  results: z.array(
    z.object({
      index: z.number().finite(),
      relevance_score: z.number().finite().optional(),
      score: z.number().finite().optional(),
    }),
  ),
});
const transcriptSchema = z.object({
  text: z.string(),
  duration: z.number().finite().nonnegative().optional(),
  segments: z
    .array(
      z.object({
        start: z.number().finite().nonnegative(),
        end: z.number().finite().nonnegative(),
        text: z.string(),
      }),
    )
    .optional(),
});

const isCohere = (p: EmbeddingProfile) =>
  p.embeddingProtocol === knowledgeEmbeddingProtocolSchema.enum.cohere_v2;

async function cohereEmbed(
  profile: EmbeddingProfile,
  body: Record<string, unknown>,
  count: number,
  signal?: AbortSignal,
): Promise<number[][]> {
  const data = parseOrThrow(
    cohereSchema,
    await postJson(
      `${profile.endpointUrl.replace(/\/$/, '')}/embed`,
      {
        model: profile.model,
        embedding_types: ['float'],
        output_dimension: profile.dimensions,
        ...body,
      },
      profile.apiKey,
      signal,
    ),
    'embed',
  );
  const vectors = data.embeddings.float;
  if (vectors.length !== count) throw badResponse(`embed 返回 ${vectors.length} 条，期望 ${count}`);
  for (const [i, v] of vectors.entries()) {
    if (v.length !== profile.dimensions)
      throw badResponse(`embed[${i}] 维度 ${v.length}，期望 ${profile.dimensions}`);
  }
  return vectors;
}

export async function embedTexts(
  profile: EmbeddingProfile,
  texts: string[],
  signal?: AbortSignal,
  inputType: 'search_document' | 'search_query' = 'search_document',
): Promise<number[][]> {
  if (texts.length === 0) return [];
  if (isCohere(profile))
    return cohereEmbed(profile, { texts, input_type: inputType }, texts.length, signal);
  const { data } = parseOrThrow(
    embeddingSchema,
    await postJson(
      `${profile.endpointUrl.replace(/\/$/, '')}/embeddings`,
      { model: profile.model, input: texts },
      profile.apiKey,
      signal,
    ),
    'embeddings',
  );
  if (data.length !== texts.length)
    throw badResponse(`embeddings 返回 ${data.length} 条，期望 ${texts.length}`);
  const check = indexGuard(texts.length);
  const vectors: number[][] = Array.from({ length: texts.length });
  for (const [pos, entry] of data.entries()) {
    const idx = entry.index ?? pos;
    check(idx);
    if (entry.embedding.length !== profile.dimensions) {
      throw badResponse(
        `embeddings[${idx}] 维度 ${entry.embedding.length}，期望 ${profile.dimensions}`,
      );
    }
    vectors[idx] = entry.embedding;
  }
  return vectors;
}

export async function embedImages(
  profile: EmbeddingProfile,
  images: { mimeType: string; dataBase64: string }[],
  signal?: AbortSignal,
): Promise<number[][]> {
  if (images.length === 0) return [];
  if (!isCohere(profile) || !profile.imageInputEnabled) {
    throw badResponse('当前 embedding profile 不支持图片向量（需要 cohere_v2 且开启图片输入）');
  }
  return cohereEmbed(
    profile,
    { images: images.map((i) => `data:${i.mimeType};base64,${i.dataBase64}`), input_type: 'image' },
    images.length,
    signal,
  );
}

export async function rerankDocuments(
  profile: RerankProfile,
  query: string,
  documents: string[],
  signal?: AbortSignal,
): Promise<Array<{ index: number; score: number }>> {
  if (documents.length === 0) return [];
  const { results } = parseOrThrow(
    rerankSchema,
    await postJson(
      `${profile.endpointUrl.replace(/\/$/, '')}/rerank`,
      { model: profile.model, query, documents },
      profile.apiKey,
      signal,
    ),
    'rerank',
  );
  if (results.length !== documents.length) {
    throw badResponse(`rerank 返回 ${results.length} 条，期望 ${documents.length}`);
  }
  const check = indexGuard(documents.length);
  return results.map((e) => {
    check(e.index);
    const score = e.relevance_score ?? e.score;
    if (score === undefined) throw badResponse(`rerank 结果缺少 index ${e.index} 的分数`);
    return { index: e.index, score };
  });
}

function toMs(seconds: number, label: string): number {
  const ms = Math.round(seconds * 1000);
  if (!Number.isSafeInteger(ms)) throw badResponse(`${label} 超出可安全表示的毫秒范围`);
  return ms;
}

export async function transcribeAudio(
  profile: AsrProfile,
  input: { data: Uint8Array; filename: string; mimeType: string },
  signal?: AbortSignal,
): Promise<AudioTranscript> {
  const audio = audioFromMime(input.mimeType);
  if (!audio) fail('UNSUPPORTED_MEDIA_TYPE', `不支持的音频 MIME: ${input.mimeType}`);
  const bytes =
    input.data.buffer instanceof ArrayBuffer
      ? new Uint8Array(input.data.buffer, input.data.byteOffset, input.data.byteLength)
      : new Uint8Array(input.data);
  const stem =
    [...(input.filename.split(/[\\/]/).pop() ?? '')]
      .filter((c) => c >= ' ' && c !== '\x7f' && c !== '"')
      .join('')
      .trim()
      .replace(/\.[^.]*$/, '') || 'audio';
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: audio.mimeType }), `${stem}.${audio.format}`);
  form.append('model', profile.model);
  form.append('response_format', 'verbose_json');
  form.append('timestamp_granularities[]', 'segment');

  const data = parseOrThrow(
    transcriptSchema,
    await postModel(
      profile.endpointUrl,
      form,
      profile.apiKey ? { authorization: `Bearer ${profile.apiKey}` } : {},
      300_000,
      signal,
    ),
    '转录',
  );
  let prevStart: number | undefined;
  const segments = (data.segments ?? []).map((seg, i) => {
    if (seg.end < seg.start) throw badResponse(`segments[${i}] 的 end 小于 start`);
    if (prevStart !== undefined && seg.start < prevStart) {
      throw badResponse(`segments[${i}] 的 start 早于前一段`);
    }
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
