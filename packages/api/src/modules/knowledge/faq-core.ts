import { sha256Hex } from '@agentport/core';
import type {
  KnowledgeFaq,
  KnowledgeFaqImportIssue,
  KnowledgeFaqTransferEntry,
  knowledgeFaqInputSchema,
} from '@agentport/shared';
import { Converter } from 'opencc-js';
import type { z } from 'zod';

export const FAQ_MAX_ITEMS = 500;
export const FAQ_MAX_BYTES = 2 * 1024 * 1024;
export const FAQ_COLUMNS = [
  'question',
  'similarQuestions',
  'negativeQuestions',
  'answers',
  'answerStrategy',
  'isRecommended',
  'enabled',
] as const;

export type FaqTransferEntry = KnowledgeFaqTransferEntry;
export type FaqInput = z.infer<typeof knowledgeFaqInputSchema>;
export interface FaqParsedRow {
  row: number;
  entry: FaqTransferEntry | null;
  issues: KnowledgeFaqImportIssue[];
}
export interface FaqExistingEntry {
  documentId: string;
  faq: KnowledgeFaq;
  enabled: boolean;
  latestDraftVersionId: string | null;
  publishedVersionId: string | null;
  updatedAt: string;
}

const URL_PATTERN = /(?:https?:\/\/|www\.)\S+/gi;
const BOUNDARY_PUNCT =
  /^[\s?.!,;:'"()[\]{}<>，。！？；：、（）【】《》“”‘’]+|[\s?.!,;:'"()[\]{}<>，。！？；：、（）【】《》“”‘’]+$/g;
const HAN_SPACE = /(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu;
const toSimplified = Converter({ from: 't', to: 'cn' });

export function normalizeFaqQuestion(value: string): string {
  return toSimplified(value.trim().replace(URL_PATTERN, ' ').toLowerCase())
    .replace(BOUNDARY_PUNCT, '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .replace(HAN_SPACE, '')
    .trim();
}

export function faqContentHash(faq: KnowledgeFaq): string {
  const clean = (values: string[], norm: (v: string) => string) =>
    [...new Set(values.map(norm).filter(Boolean))].sort();
  return sha256Hex(
    JSON.stringify([
      normalizeFaqQuestion(faq.question),
      clean(faq.similarQuestions, normalizeFaqQuestion),
      clean(faq.negativeQuestions, normalizeFaqQuestion),
      clean(faq.answers, (v) => v.trim()),
    ]),
  );
}
