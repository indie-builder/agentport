import { z } from 'zod';
import { chatEventSchema, sandboxTaskSchema } from './chat.js';
import { sandboxInputCommandSchema } from './questions.js';
import { int, posInt, reqStr, stringMap } from './schema-helpers.js';

export const SUPERVISOR_INPUT_MAX_BYTES = 8 * 1024 * 1024;
export const SUPERVISOR_CANCEL_GRACE_MS = 5_000;
export const APPROVAL_RUN_ID_HEADER = 'x-agentport-run-id';

export const supervisorInputSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('start'), runId: reqStr, task: sandboxTaskSchema, env: stringMap }),
  z.object({ type: z.literal('input'), runId: reqStr, command: sandboxInputCommandSchema }),
  z.object({ type: z.literal('cancel'), runId: reqStr }),
]);
export type SupervisorInput = z.infer<typeof supervisorInputSchema>;
export type SupervisorInputFrame = z.input<typeof supervisorInputSchema>;

export const supervisorOutputSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready') }),
  z.object({ type: z.literal('started'), runId: reqStr }),
  z.object({ type: z.literal('event'), runId: reqStr, event: chatEventSchema }),
  z.object({ type: z.literal('stderr'), runId: reqStr, text: z.string() }),
  z.object({
    type: z.literal('settled'),
    runId: reqStr,
    code: int.nullable(),
    signal: z.string().nullable(),
    stopped: z.boolean(),
    error: z.string().optional(),
  }),
  z.object({
    type: z.literal('rejected'),
    runId: z.string(),
    code: z.enum(['BUSY', 'NOT_ACTIVE', 'INVALID_COMMAND', 'SPAWN_FAILED']),
    message: z.string(),
  }),
]);
export type SupervisorOutput = z.infer<typeof supervisorOutputSchema>;

export const SESSION_CLEANUP_REQUEST_CHANNEL = 'session-cleanup:requests';
const SESSION_CLEANUP_ACK_PREFIX = 'session-cleanup:ack:';
export const SESSION_CLEANUP_TIMEOUT_MS = 10_000;

export function sessionCleanupAckChannel(requestId: string): string {
  return `${SESSION_CLEANUP_ACK_PREFIX}${requestId}`;
}

export const sessionCleanupTargetSchema = z.object({
  conversationId: reqStr,
  sandboxIds: z.array(reqStr),
});
export type SessionCleanupTarget = z.infer<typeof sessionCleanupTargetSchema>;

export const sessionCleanupRequestSchema = z.object({
  requestId: reqStr,
  deadline: posInt,
  targets: z.array(sessionCleanupTargetSchema).min(1),
});
export type SessionCleanupRequest = z.infer<typeof sessionCleanupRequestSchema>;

export const sessionCleanupAckSchema = z.discriminatedUnion('ok', [
  z.object({ requestId: reqStr, ok: z.literal(true) }),
  z.object({ requestId: reqStr, ok: z.literal(false), error: z.string() }),
]);
export type SessionCleanupAck = z.infer<typeof sessionCleanupAckSchema>;

export type ExecutionSettlement =
  | { state: 'stopped'; code: number | null; signal: string | null }
  | { state: 'unconfirmed'; error: string };
