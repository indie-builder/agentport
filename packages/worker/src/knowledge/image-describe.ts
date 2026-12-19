import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';

import * as core from '@agentport/core';
import * as S from '@agentport/shared';
import { query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

import { sdkEnv } from '../config.js';
import { hermeticQueryOptions, ONE_SHOT_NO_RESULT_MESSAGE, runOneShotSdkQuery } from '../one-shot-sdk.js';
import { resolveTmpDir } from '../tmp.js';

const IMG_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const IMG_CANCEL = '图片描述已取消';
const IMG_SCHEMA = z.object({ text: z.string() });

function hasJpegEoi(data: Uint8Array): boolean {
  let end = data.length;
  while (end > 0) {
    const b = data[end - 1];
    if (b !== 0x00 && b !== 0x09 && b !== 0x0a && b !== 0x0d && b !== 0x20) break;
    end -= 1;
  }
  return end >= 2 && data[end - 2] === 0xff && data[end - 1] === 0xd9;
}

function inspectGifBounds(data: Uint8Array): { width: number; height: number; frames: number } {
  if (data.length < 13) return { width: 0, height: 0, frames: 1 };
  const sig = Buffer.from(data.subarray(0, 6)).toString('ascii');
  if (sig !== 'GIF87a' && sig !== 'GIF89a') return { width: 0, height: 0, frames: 1 };
  let maxW = (data[6] ?? 0) | ((data[7] ?? 0) << 8);
  let maxH = (data[8] ?? 0) | ((data[9] ?? 0) << 8);
  const packed = data[10] ?? 0;
  let pos = 13 + (packed & 0x80 ? 3 * (1 << ((packed & 0x07) + 1)) : 0);
  const skipSubBlocks = () => {
    while (pos < data.length) {
      const len = data[pos++] ?? 0;
      if (len === 0) break;
      pos += len;
    }
  };
  let frames = 0;
  while (pos < data.length) {
    const b = data[pos];
    if (b === 0x00) {
      pos += 1;
      continue;
    }
    if (b === 0x3b) break;
    if (b === 0x21) {
      pos += 2;
      skipSubBlocks();
      continue;
    }
    if (b === 0x2c) {
      if (pos + 10 > data.length) break;
      const fw = (data[pos + 5] ?? 0) | ((data[pos + 6] ?? 0) << 8);
      const fh = (data[pos + 7] ?? 0) | ((data[pos + 8] ?? 0) << 8);
      maxW = Math.max(maxW, fw);
      maxH = Math.max(maxH, fh);
      frames += 1;
      const localPacked = data[pos + 9] ?? 0;
      pos += 10;
      if (localPacked & 0x80) pos += 3 * (1 << ((localPacked & 0x07) + 1));
      pos += 1;
      skipSubBlocks();
      continue;
    }
    break;
  }
  return { width: maxW, height: maxH, frames: Math.max(1, frames) };
}

function countWebpFrames(data: Uint8Array): number {
  if (
    data.length < 12 ||
    Buffer.from(data.subarray(0, 4)).toString('ascii') !== 'RIFF' ||
    Buffer.from(data.subarray(8, 12)).toString('ascii') !== 'WEBP'
  )
    return 1;
  let pos = 12;
  let frames = 0;
  while (pos + 8 <= data.length) {
    const size =
      ((data[pos + 4] ?? 0) |
        ((data[pos + 5] ?? 0) << 8) |
        ((data[pos + 6] ?? 0) << 16) |
        ((data[pos + 7] ?? 0) << 24)) >>>
      0;
    if (data[pos] === 0x41 && data[pos + 1] === 0x4e && data[pos + 2] === 0x4d && data[pos + 3] === 0x46) frames += 1;
    const next = pos + 8 + size + (size & 1);
    if (next <= pos || next > data.length) break;
    pos = next;
  }
  return Math.max(1, frames);
}

export async function assertUsableImage({ mimeType, data }: { mimeType: string; data: Uint8Array }): Promise<void> {
  if (!IMG_MIMES.has(mimeType)) throw new Error(`不支持的图片 MIME: ${mimeType}`);
  if (data.length > S.KNOWLEDGE_IMAGE_MAX_BYTES) throw new Error('图片超过 5MiB，不能供视觉模型直接读取');
  const decode = async <T>(fn: () => Promise<T>) => {
    try {
      return await fn();
    } catch (err) {
      if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'ERR_IMAGE_TOO_MANY_PIXELS')
        core.fail('INVALID_INPUT', '图片像素超过上限，不能供视觉模型直接读取');
      throw new Error(`图片无法解码：${S.errorText(err)}`);
    }
  };
  const gif = mimeType === 'image/gif' ? inspectGifBounds(data) : null;
  if (gif && gif.width * gif.height * gif.frames > S.KNOWLEDGE_IMAGE_MAX_PIXELS)
    core.fail('INVALID_INPUT', '图片像素超过上限，不能供视觉模型直接读取');
  const meta = await decode(() => new Bun.Image(data, { maxPixels: S.KNOWLEDGE_IMAGE_MAX_PIXELS }).metadata());
  const w = gif ? Math.max(meta.width, gif.width) : meta.width;
  const h = gif ? Math.max(meta.height, gif.height) : meta.height;
  const frames = gif ? gif.frames : mimeType === 'image/webp' ? countWebpFrames(data) : 1;
  const px = w * h * frames;
  if (px === 0 || px > S.KNOWLEDGE_IMAGE_MAX_PIXELS)
    core.fail('INVALID_INPUT', '图片像素超过上限，不能供视觉模型直接读取');
  if (mimeType === 'image/png' && Buffer.from(data.subarray(-8)).toString('latin1') !== 'IEND\xaeB\x60\x82')
    throw new Error('图片无法解码：PNG 数据被截断');
  if (mimeType === 'image/jpeg' && !hasJpegEoi(data)) throw new Error('图片无法解码：JPEG 数据被截断');
  await decode(() => new Bun.Image(data, { maxPixels: S.KNOWLEDGE_IMAGE_MAX_PIXELS }).resize(1, 1).png().bytes());
}

export async function describeKnowledgeImage(
  {
    image,
    settings,
    signal,
  }: { image: { mimeType: string; data: Uint8Array }; settings: S.KnowledgeImageProcessing; signal: AbortSignal },
  anthropicBaseUrl: string | undefined,
  envOverrides?: Record<string, string>,
) {
  if (signal.aborted) throw new Error(IMG_CANCEL);
  await assertUsableImage(image);
  if (!settings.enabled) throw new Error('图片处理未启用');
  const model = settings.model;
  if (!model) throw new Error('图片处理缺少视觉模型');

  const data = Buffer.from(image.data).toString('base64');
  const mediaType = image.mimeType as 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
  const extra = settings.customInstructions.trim() ? `\n补充要求：${settings.customInstructions.trim()}` : '';
  const result = { ocr: null as string | null, caption: null as string | null, warnings: [] as string[] };
  const outputFormat = { type: 'json_schema' as const, schema: z.toJSONSchema(IMG_SCHEMA, { target: 'draft-7' }) };

  for (const action of ['ocr', 'caption'] as const) {
    if (!(action === 'ocr' ? settings.ocrEnabled : settings.captionEnabled)) continue;
    if (signal.aborted) throw new Error(IMG_CANCEL);
    const text =
      action === 'ocr'
        ? `识别图片中的全部文字，按阅读顺序输出纯文本；没有文字时 text 返回空字符串。只返回 JSON。${extra}`
        : `描述这张图片的内容、结构与关键信息，使用${settings.descriptionLanguage}。只返回 JSON。${extra}`;
    const cwd = await mkdtemp(join(resolveTmpDir(), 'pace-knowledge-image-'));
    const content: SDKUserMessage['message']['content'] = [
      { type: 'text', text },
      { type: 'image', source: { type: 'base64', media_type: mediaType, data } },
    ];
    let val: string | null = null;
    try {
      const out = await runOneShotSdkQuery({
        signal,
        cwd,
        create: (abortController) =>
          query({
            prompt: (async function* () {
              yield { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null };
            })(),
            options: hermeticQueryOptions({
              model,
              cwd,
              anthropicBaseUrl,
              ...(envOverrides ? { env: { ...sdkEnv(cwd, anthropicBaseUrl), ...envOverrides } } : {}),
              maxTurns: 2,
              maxBudgetUsd: 0.5,
              abortController,
              outputFormat,
            }),
          }),
        onSuccessFrame: (m) => {
          const p = IMG_SCHEMA.safeParse(m.structured_output);
          if (p.success && p.data.text.trim()) val = p.data.text.trim();
        },
      });
      if (out.status === 'aborted') throw new Error(IMG_CANCEL);
      const err =
        out.status === 'no_result'
          ? ONE_SHOT_NO_RESULT_MESSAGE
          : out.status === 'failure'
            ? out.message
            : val === null
              ? '输出为空'
              : null;
      if (err) result.warnings.push(`${action}: ${err}`);
      else result[action] = val;
    } catch (err) {
      if (signal.aborted) throw new Error(IMG_CANCEL);
      result.warnings.push(`${action}: ${S.errorText(err)}`.slice(0, 300));
    }
  }
  return result;
}
