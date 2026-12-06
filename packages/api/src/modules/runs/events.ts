import type { repo } from '@agentport/db';
import { type ChatEvent, isTerminalRunStatus, wireFailureKind } from '@agentport/shared';
import type { SSEStreamingApi } from 'hono/streaming';

import { isoDates } from '../../lib/iso.js';

type Run = Pick<
  NonNullable<Awaited<ReturnType<typeof repo.chat.getRun>>>,
  'status' | 'costUsd' | 'turns' | 'error' | 'errorKind'
>;
export const toRunDetail = (d: NonNullable<Awaited<ReturnType<typeof repo.runs.getRunDetail>>>) => ({
  ...d,
  run: isoDates(d.run),
});
export function terminalRunEvent(r: Run): ChatEvent | null {
  if (!isTerminalRunStatus(r.status)) return null;
  return {
    type: 'run_finished',
    status: r.status,
    ...(r.costUsd !== null && { costUsd: Number(r.costUsd) }),
    ...(r.turns !== null && { turns: r.turns }),
    ...(r.error !== null && { error: r.error }),
    ...(r.errorKind !== null && { failureKind: wireFailureKind(r.errorKind) }),
  };
}
export const writeChatEvent = (s: SSEStreamingApi, e: ChatEvent, id?: string) =>
  s.writeSSE({ data: JSON.stringify(e), ...(id ? { id } : {}) });
