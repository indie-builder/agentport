import { KnowledgeParseError, type ParsedDocument } from '@agentport/core';
import { errorText } from '@agentport/shared';
import { assertUsableImage } from './image-processing.js';
import { parseWithDocling } from './parsing/docling.js';
import {
  detectFormat,
  imageDocument,
  LOCAL_PARSERS,
  normalizeMime,
  sniffImage,
} from './parsing/formats.js';

export type { ParsedBlock, ParsedDocument, ParsedImage } from '@agentport/core';
export { isTableBlock, KnowledgeParseError, markdownBlocks } from '@agentport/core';

export async function parseDocument(input: {
  bytes: Uint8Array;
  filename: string;
  mimeType: string;
  parserUrl?: string;
  parserKey?: string;
  signal?: AbortSignal;
}): Promise<ParsedDocument> {
  if (input.signal?.aborted) throw new KnowledgeParseError('aborted', '解析已取消');
  const declared = normalizeMime(input.mimeType);
  const sniffed = sniffImage(input.bytes);
  if (sniffed) {
    if (declared.startsWith('image/') && declared !== sniffed.mimeType) {
      throw new KnowledgeParseError(
        'invalid_input',
        `图片声明为 ${declared}，实际内容是 ${sniffed.mimeType}`,
      );
    }
    await assertUsableImage({ mimeType: sniffed.mimeType, data: input.bytes }).catch(
      (err: unknown) => {
        throw new KnowledgeParseError('invalid_input', errorText(err));
      },
    );
    return imageDocument(input.bytes, sniffed);
  }
  if (declared.startsWith('image/') && !input.parserUrl) {
    throw new KnowledgeParseError(
      'unsupported',
      `${input.filename}（${input.mimeType}）不是受支持的图片格式（PNG/JPEG/GIF/WebP）`,
    );
  }
  const format = detectFormat(input.filename, input.mimeType);
  if (format === 'docling') {
    if (!input.parserUrl) {
      throw new KnowledgeParseError(
        'parser_unavailable',
        `${input.filename}（${input.mimeType}）需要配置 Docling 解析服务`,
      );
    }
    return parseWithDocling({
      bytes: input.bytes,
      filename: input.filename,
      mimeType: input.mimeType,
      parserUrl: input.parserUrl,
      parserKey: input.parserKey,
      signal: input.signal,
    });
  }
  return LOCAL_PARSERS[format](new TextDecoder('utf-8').decode(input.bytes));
}
