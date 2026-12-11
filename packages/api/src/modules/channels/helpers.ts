import { fail } from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import { repo } from '@agentport/db';
import { type ChannelMessage, channelMessageCreatedEvent } from '@agentport/shared';

import { authorize, requireUser } from '../../http/access.js';
import type { RequestContext as Ctx } from '../../http/context.js';
import * as E from '../../http/errors.js';
import { publishChannelEventSafely } from '../../queue/producer.js';
import { readConvOutput } from '../chat/access.js';

type RunRef = { id: string; runId: string };
export const sub = (c: Ctx) => ({ businessId: requireUser(c).businessId });
export const pubChMsg = (l: Logger, id: string, m: ChannelMessage, f: Record<string, unknown> = {}) =>
  publishChannelEventSafely(l, id, channelMessageCreatedEvent(id, m), f);
export async function auditChRead(c: Ctx, ch: { id: string; createdBy: string }) {
  const { grants } = requireUser(c);
  if (!grants.some((x) => x.permissionId === 'conversations.read' && x.scope === 'platform')) return;
  await authorize(c, 'conversations.read', {
    objectId: ch.id,
    createdBy: ch.createdBy,
    privateContent: true,
  });
}
export async function memberRun(c: Ctx, p: RunRef) {
  const uid = requireUser(c).businessId;
  const r = await repo.channels.getChannelRunForMember(c.db, uid, p.id, p.runId);
  return r ?? fail('NOT_FOUND', E.RUN_NOT_IN_CHANNEL_MESSAGE);
}
export async function runConv(c: Ctx, runId: string) {
  return (await repo.runs.getRunDetail(c.db, runId)) ?? fail('NOT_FOUND', E.RUN_NOT_FOUND_MESSAGE);
}
export async function readChOutput(c: Ctx, p: RunRef, path: string) {
  await memberRun(c, p);
  const { conversation } = await runConv(c, p.runId);
  return readConvOutput(c, conversation, p.runId, path, 'channel');
}
