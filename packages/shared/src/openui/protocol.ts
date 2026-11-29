import { z } from 'zod';
import { HTTP_URL_ONLY_MESSAGE } from '../errors.js';
import { parseUrl } from '../schema-helpers.js';

export function isSafeOpenUrl(url: string): boolean {
  const parsed = parseUrl(url);
  return parsed !== null && (parsed.protocol === 'http:' || parsed.protocol === 'https:');
}

const s = z.string();
const jr = z.record(s, z.unknown());
const actionPayload = {
  params: jr.default({}),
  message: s.min(1).max(64 * 1024),
  context: z.unknown().optional(),
  formState: jr.optional(),
  formName: s.max(256).optional(),
  messageId: s.min(1).optional(),
  blockKey: s.min(1).max(256).optional(),
};
export const openUiActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('continue_conversation'), ...actionPayload }),
  z.object({
    type: z.literal('open_url'),
    ...actionPayload,
    params: z.object({ url: s.refine(isSafeOpenUrl, HTTP_URL_ONLY_MESSAGE) }),
  }),
]);
export type OpenUiAction = z.infer<typeof openUiActionSchema>;
export const openUiActionPartSchema = z.object({
  type: z.literal('openui_action'),
  context: z.unknown().optional(),
  formState: jr.optional(),
  formName: s.optional(),
});
export const openUiStateEnvelopeSchema = z.object({ version: z.literal(1), blocks: jr });
export const OPENUI_STATE_MAX_BYTES = 64 * 1024;
export const OPENUI_STATE_TOTAL_MAX_BYTES = 256 * 1024;
export interface OpenUiPromptOptions {
  examples: readonly string[];
  additionalRules: readonly string[];
}
export interface OpenUiToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
}
export const openUiToolResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ok'), data: z.unknown() }),
  z.object({ status: z.literal('error'), error: s }),
  z.object({ status: z.literal('approval_required'), approvalId: s }),
]);
export type OpenUiToolResult = z.infer<typeof openUiToolResultSchema>;
