import { describe, expect, test } from 'bun:test';

import { buildSilentWav, composeChunkIndexText, inspectKnowledgeAudio } from '../src/index.js';

describe('knowledge helpers', () => {
  test('buildSilentWav produces a valid 16-bit mono PCM WAV recognized by inspectKnowledgeAudio', async () => {
    const wav = buildSilentWav(100, 16_000);
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    expect(Buffer.from(wav.subarray(0, 4)).toString('ascii')).toBe('RIFF');
    expect(Buffer.from(wav.subarray(8, 12)).toString('ascii')).toBe('WAVE');
    expect(Buffer.from(wav.subarray(12, 16)).toString('ascii')).toBe('fmt ');
    expect(Buffer.from(wav.subarray(36, 40)).toString('ascii')).toBe('data');
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(3200);
    expect(wav.byteLength).toBe(44 + 3200);
    expect(wav.subarray(44).every((b) => b === 0)).toBe(true);

    const inspected = await inspectKnowledgeAudio({ data: wav, filename: 'ping.wav', mimeType: 'audio/wav' });
    expect(inspected).toEqual({ format: 'wav', mimeType: 'audio/wav' });
  });

  test('composeChunkIndexText appends non-empty trimmed questions to chunk content', () => {
    expect(composeChunkIndexText('正文内容')).toBe('正文内容');
    expect(composeChunkIndexText('正文内容', [])).toBe('正文内容');
    expect(composeChunkIndexText('正文内容', ['  ', ''])).toBe('正文内容');
    expect(composeChunkIndexText('正文内容', [' 如何配置？ ', '', '支持哪些格式？'])).toBe(
      '正文内容\n如何配置？\n支持哪些格式？',
    );
  });
});
