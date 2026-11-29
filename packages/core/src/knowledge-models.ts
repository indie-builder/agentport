import {
  type KNOWLEDGE_EMBEDDING_DIMENSIONS,
  type KnowledgeEmbeddingProtocol,
  knowledgeEmbeddingProtocolSchema,
} from '@agentport/shared';
import { fileTypeFromBuffer } from 'file-type';
import { z } from 'zod';
import { fail } from './errors.js';

export type KnowledgeAudioFormat = 'mp3' | 'wav' | 'm4a' | 'flac' | 'ogg';
const AUDIO_MAX_BYTES = 25_000_000;
const AUDIO_TOO_LARGE_MESSAGE = `音频文件超过 ${AUDIO_MAX_BYTES} 字节上限`;
const AUDIO_FORMATS: Record<
  KnowledgeAudioFormat,
  { mimeType: string; declaredMimes: readonly string[] }
> = {
  mp3: { mimeType: 'audio/mpeg', declaredMimes: ['audio/mpeg', 'audio/mp3'] },
  wav: { mimeType: 'audio/wav', declaredMimes: ['audio/wav', 'audio/x-wav', 'audio/wave'] },
  m4a: { mimeType: 'audio/mp4', declaredMimes: ['audio/mp4', 'audio/x-m4a', 'audio/m4a'] },
  flac: { mimeType: 'audio/flac', declaredMimes: ['audio/flac', 'audio/x-flac'] },
  ogg: { mimeType: 'audio/ogg', declaredMimes: ['audio/ogg', 'application/ogg'] },
};
const DECLARED_MIME_FORMAT = new Map<string, KnowledgeAudioFormat>(
  Object.entries(AUDIO_FORMATS).flatMap(([fmt, e]) =>
    e.declaredMimes.map((m) => [m, fmt as KnowledgeAudioFormat] as const),
  ),
);
const AUDIO_SUFFIX = new Set([
  ...Object.keys(AUDIO_FORMATS),
  ...'oga opus spx aac m4b wma amr weba aiff aif mp2 mpga mka'.split(' '),
]);
const normalizeMime = (mimeType: string) => mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
const detectedAudioFormat = (detected: {
  ext: string;
  mime: string;
}): KnowledgeAudioFormat | null =>
  detected.ext === 'mp3' ||
  detected.ext === 'wav' ||
  detected.ext === 'm4a' ||
  detected.ext === 'flac'
    ? detected.ext
    : ['ogg', 'oga', 'opus', 'spx'].includes(detected.ext) && detected.mime.startsWith('audio/ogg')
      ? 'ogg'
      : null;

export async function inspectKnowledgeAudio(input: {
  data: Uint8Array;
  filename: string;
  mimeType: string;
}) {
  const { data } = input;
  const declaredMime = normalizeMime(input.mimeType);
  const base = input.filename.split(/[\\/]/).pop() ?? '';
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
  if (overLimit && declaredAudio) fail('PAYLOAD_TOO_LARGE', AUDIO_TOO_LARGE_MESSAGE);

  const recognized = await fileTypeFromBuffer(data);
  /** file-type 22.3.0 只检查 FORM 魔数；AIFF/AIFC 还要求 IFF 类型字段成立。 */
  const aiffOk =
    data.length >= 12 && ['AIFF', 'AIFC'].includes(String.fromCharCode(...data.subarray(8, 12)));
  const detected = recognized?.ext === 'aif' && !aiffOk ? null : recognized;
  if (!detected) {
    if (declaredAudio) fail('UNSUPPORTED_MEDIA_TYPE', '内容不是可识别的音频格式');
    return null;
  }
  const format = detectedAudioFormat(detected);
  if (!format) {
    if (detected.mime.startsWith('audio/') || detected.mime === 'application/ogg') {
      if (overLimit) fail('PAYLOAD_TOO_LARGE', AUDIO_TOO_LARGE_MESSAGE);
      fail('UNSUPPORTED_MEDIA_TYPE', `不支持的音频格式: ${detected.ext}`);
    }
    if (declaredAudio) fail('INVALID_INPUT', `声明为音频，实际识别为 ${detected.mime}`);
    return null;
  }
  if (overLimit) fail('PAYLOAD_TOO_LARGE', AUDIO_TOO_LARGE_MESSAGE);
  if (
    declaredMime &&
    declaredMime !== 'application/octet-stream' &&
    DECLARED_MIME_FORMAT.get(declaredMime) !== format
  )
    fail('INVALID_INPUT', `MIME ${declaredMime} 与实际音频格式 ${format} 不一致`);
  if (suffix && (suffix in AUDIO_FORMATS ? suffix : null) !== format)
    fail('INVALID_INPUT', `后缀 .${suffix} 与实际音频格式 ${format} 不一致`);
  return { format, mimeType: AUDIO_FORMATS[format].mimeType };
}

/** endpointUrl 是完整最终 URL，不做 vendored `/v1` 或路径拼接。 */
export interface AsrProfile {
  endpointUrl: string;
  model: string;
  apiKey?: string;
}
interface EmbeddingProfile extends AsrProfile {
  dimensions: typeof KNOWLEDGE_EMBEDDING_DIMENSIONS;
  embeddingProtocol?: KnowledgeEmbeddingProtocol;
  imageInputEnabled?: boolean;
}
export interface AudioTranscript {
  text: string;
  durationMs: number | null;
  segments: Array<{ text: string; timeFromMs: number; timeToMs: number }>;
}
type KnowledgeModelFailureKind = 'auth' | 'rate_limit' | 'timeout' | 'bad_response' | 'unavailable';

export class KnowledgeModelError extends Error {
  constructor(
    readonly kind: KnowledgeModelFailureKind,
    message: string,
  ) {
    super(message);
    this.name = 'KnowledgeModelError';
  }
}

const [REQUEST_TIMEOUT_MS, ASR_TIMEOUT_MS] = [30_000, 300_000];
const badResponse = (message: string) => new KnowledgeModelError('bad_response', message);
const classifyStatus = (s: number): KnowledgeModelFailureKind =>
  s === 401 || s === 403
    ? 'auth'
    : s === 429
      ? 'rate_limit'
      : s === 408 || s >= 500
        ? 'unavailable'
        : 'bad_response';

async function postEndpoint(
  url: string,
  body: string | FormData,
  profile: { apiKey?: string },
  timeoutMs: number,
  signal?: AbortSignal,
) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const headers: Record<string, string> = {
    ...(typeof body === 'string' && { 'content-type': 'application/json' }),
    ...(profile.apiKey && { authorization: `Bearer ${profile.apiKey}` }),
  };
  let text: string;
  try {
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      headers,
      body,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) {
      const snippet = (await response.text().catch(() => '')).slice(0, 200).replace(/\s+/g, ' ');
      throw new KnowledgeModelError(
        classifyStatus(response.status),
        `HTTP ${response.status}: ${snippet}`,
      );
    }
    text = await response.text();
  } catch (err) {
    if (err instanceof KnowledgeModelError || signal?.aborted) throw err;
    if (timeout.aborted) throw new KnowledgeModelError('timeout', `请求超时: ${url}`);
    if (err instanceof Error && (err as Error & { code?: unknown }).code === 'UnexpectedRedirect')
      throw badResponse(`端点返回重定向: ${url}`);
    throw new KnowledgeModelError('unavailable', `无法连接模型端点: ${url}`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw badResponse('响应不是合法 JSON');
  }
}

function parseResponse<T>(schema: z.ZodType<T>, payload: unknown, label: string) {
  const parsed = schema.safeParse(payload);
  if (!parsed.success)
    throw badResponse(`${label} 响应不合法: ${parsed.error.issues[0]?.message ?? 'unknown'}`);
  return parsed.data;
}
function assertResultCount(actual: number, expected: number, label: string) {
  if (actual !== expected) throw badResponse(`${label} 返回 ${actual} 条，期望 ${expected}`);
}
function indexGuard(count: number) {
  const seen = new Set<number>();
  return (index: number) => {
    if (!Number.isInteger(index) || index < 0 || index >= count)
      throw badResponse(`响应 index ${index} 超出输入范围 0..${count - 1}`);
    if (seen.has(index)) throw badResponse(`响应 index ${index} 重复`);
    seen.add(index);
  };
}

const nf = z.number().finite();
const embeddingResponseSchema = z.object({
  data: z.array(z.object({ index: nf.optional(), embedding: z.array(nf) })),
});
const rerankResponseSchema = z.object({
  results: z.array(z.object({ index: nf, relevance_score: nf.optional(), score: nf.optional() })),
});
const cohereEmbeddingResponseSchema = z.object({
  embeddings: z.object({ float: z.array(z.array(nf)) }),
});
const transcriptResponseSchema = z.object({
  text: z.string(),
  duration: nf.nonnegative().optional(),
  segments: z
    .array(z.object({ start: nf.nonnegative(), end: nf.nonnegative(), text: z.string() }))
    .optional(),
});

const postModelJson = (
  profile: AsrProfile,
  path: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
) =>
  postEndpoint(
    `${profile.endpointUrl.replace(/\/$/, '')}${path}`,
    JSON.stringify({ model: profile.model, ...body }),
    profile,
    REQUEST_TIMEOUT_MS,
    signal,
  );

async function cohereEmbed(
  profile: EmbeddingProfile,
  body: Record<string, unknown>,
  count: number,
  signal?: AbortSignal,
) {
  const payload = await postModelJson(
    profile,
    '/embed',
    { embedding_types: ['float'], output_dimension: profile.dimensions, ...body },
    signal,
  );
  const vectors = parseResponse(cohereEmbeddingResponseSchema, payload, 'embed').embeddings.float;
  assertResultCount(vectors.length, count, 'embed');
  for (const [index, vector] of vectors.entries())
    if (vector.length !== profile.dimensions)
      throw badResponse(`embed[${index}] 维度 ${vector.length}，期望 ${profile.dimensions}`);
  return vectors;
}

export async function embedTexts(
  profile: EmbeddingProfile,
  texts: string[],
  signal?: AbortSignal,
  inputType: 'search_document' | 'search_query' = 'search_document',
): Promise<number[][]> {
  if (texts.length === 0) return [];
  if (profile.embeddingProtocol === knowledgeEmbeddingProtocolSchema.enum.cohere_v2)
    return cohereEmbed(profile, { texts, input_type: inputType }, texts.length, signal);
  const payload = await postModelJson(profile, '/embeddings', { input: texts }, signal);
  const { data } = parseResponse(embeddingResponseSchema, payload, 'embeddings');
  assertResultCount(data.length, texts.length, 'embeddings');
  const checkIndex = indexGuard(texts.length);
  const vectors: number[][] = Array.from({ length: texts.length });
  for (const [position, entry] of data.entries()) {
    const index = entry.index ?? position;
    checkIndex(index);
    if (entry.embedding.length !== profile.dimensions)
      throw badResponse(
        `embeddings[${index}] 维度 ${entry.embedding.length}，期望 ${profile.dimensions}`,
      );
    vectors[index] = entry.embedding;
  }
  return vectors;
}

export function embedImages(
  profile: EmbeddingProfile,
  images: { mimeType: string; dataBase64: string }[],
  signal?: AbortSignal,
) {
  if (images.length === 0) return Promise.resolve([]);
  if (
    profile.embeddingProtocol !== knowledgeEmbeddingProtocolSchema.enum.cohere_v2 ||
    !profile.imageInputEnabled
  )
    throw badResponse('当前 embedding profile 不支持图片向量（需要 cohere_v2 且开启图片输入）');
  return cohereEmbed(
    profile,
    {
      images: images.map((img) => `data:${img.mimeType};base64,${img.dataBase64}`),
      input_type: 'image',
    },
    images.length,
    signal,
  );
}

export async function rerankDocuments(
  profile: AsrProfile,
  query: string,
  documents: string[],
  signal?: AbortSignal,
) {
  if (documents.length === 0) return [];
  const payload = await postModelJson(profile, '/rerank', { query, documents }, signal);
  const { results } = parseResponse(rerankResponseSchema, payload, 'rerank');
  assertResultCount(results.length, documents.length, 'rerank');
  const checkIndex = indexGuard(documents.length);
  return results.map((entry) => {
    checkIndex(entry.index);
    const score = entry.relevance_score ?? entry.score;
    if (score === undefined) throw badResponse(`rerank 结果缺少 index ${entry.index} 的分数`);
    return { index: entry.index, score };
  });
}

function toMilliseconds(seconds: number, label: string) {
  const ms = Math.round(seconds * 1000);
  if (!Number.isSafeInteger(ms)) throw badResponse(`${label} 超出可安全表示的毫秒范围`);
  return ms;
}

export async function transcribeAudio(
  profile: AsrProfile,
  input: { data: Uint8Array; filename: string; mimeType: string },
  signal?: AbortSignal,
): Promise<AudioTranscript> {
  const format = DECLARED_MIME_FORMAT.get(normalizeMime(input.mimeType));
  if (!format) fail('UNSUPPORTED_MEDIA_TYPE', `不支持的音频 MIME: ${input.mimeType}`);
  const audioBytes =
    input.data.buffer instanceof ArrayBuffer
      ? new Uint8Array(input.data.buffer, input.data.byteOffset, input.data.byteLength)
      : new Uint8Array(input.data);
  const base = [...(input.filename.split(/[\\/]/).pop() ?? '')]
    .filter((ch) => ch >= ' ' && ch !== '\x7f' && ch !== '"')
    .join('')
    .trim();
  const form = new FormData();
  form.append(
    'file',
    new Blob([audioBytes], { type: AUDIO_FORMATS[format].mimeType }),
    `${base.replace(/\.[^.]*$/, '') || 'audio'}.${format}`,
  );
  form.append('model', profile.model);
  form.append('response_format', 'verbose_json');
  form.append('timestamp_granularities[]', 'segment');

  const parsed = parseResponse(
    transcriptResponseSchema,
    await postEndpoint(profile.endpointUrl, form, profile, ASR_TIMEOUT_MS, signal),
    '转录',
  );
  const segments: AudioTranscript['segments'] = [];
  let previousStart: number | undefined;
  for (const [index, segment] of (parsed.segments ?? []).entries()) {
    if (segment.end < segment.start) throw badResponse(`segments[${index}] 的 end 小于 start`);
    if (previousStart !== undefined && segment.start < previousStart)
      throw badResponse(`segments[${index}] 的 start 早于前一段`);
    previousStart = segment.start;
    segments.push({
      text: segment.text,
      timeFromMs: toMilliseconds(segment.start, `segments[${index}].start`),
      timeToMs: toMilliseconds(segment.end, `segments[${index}].end`),
    });
  }
  return {
    text: parsed.text,
    durationMs: parsed.duration === undefined ? null : toMilliseconds(parsed.duration, 'duration'),
    segments,
  };
}
