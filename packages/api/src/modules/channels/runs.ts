import { channelsContract } from '@agentport/contract/channels';
import { fail } from '@agentport/core';
import { repo } from '@agentport/db';
import { type OutputFile, outputContentSchema, publicRunQuestion } from '@agentport/shared';
import { implement } from '@orpc/server';
import { requireUser } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import {
  isAppError,
  RUN_NOT_FOUND_MESSAGE,
  RUN_NOT_IN_CHANNEL_MESSAGE,
} from '../../http/errors.js';
import { invalidCursor } from '../../http/pagination.js';
import {
  listWorkspaceOutputs,
  OUTPUT_MISSING_MESSAGE,
  previewText,
  readWorkspaceOutput,
} from '../../lib/outputs.js';
import { toRunDetail } from '../runs/events.js';
import { answerRunQuestion } from '../runs/questions.js';

const ANSWER_FORBIDDEN = '当前频道角色无权回答该提问';

async function memberRun(context: RequestContext, channelId: string, runId: string) {
  const access = await repo.channelControl.getChannelRunForMember(
    context.db,
    requireUser(context).businessId,
    channelId,
    runId,
  );
  return access ?? fail('NOT_FOUND', RUN_NOT_IN_CHANNEL_MESSAGE);
}

async function runConversation(context: RequestContext, runId: string) {
  const detail = await repo.runs.getRunDetail(context.db, runId);
  return detail ?? fail('NOT_FOUND', RUN_NOT_FOUND_MESSAGE);
}

export async function readChannelRunOutput(
  context: RequestContext,
  channelId: string,
  runId: string,
  path: string,
): Promise<{ file: OutputFile; data: Buffer }> {
  await memberRun(context, channelId, runId);
  const detail = await runConversation(context, runId);
  const slug = await repo.agents.findAgentSlug(context.db, detail.conversation.agentId);
  if (slug === null) return fail('NOT_FOUND', OUTPUT_MISSING_MESSAGE);
  try {
    return await readWorkspaceOutput(context, {
      slug,
      conversationId: detail.conversation.id,
      runId,
      path,
    });
  } catch (err) {
    if (isAppError(err) && err.code === 'NOT_FOUND')
      return fail('NOT_FOUND', OUTPUT_MISSING_MESSAGE);
    if (isAppError(err) && err.code === 'INVALID_INPUT') {
      return fail('INVALID_INPUT', '所选成果路径不合法；请刷新成果列表后重试');
    }
    throw err;
  }
}

const os = implement(channelsContract).$context<RequestContext>();
export const channelsRunsRouter = {
  runDetail: os.runDetail.handler(async ({ input, context }) => {
    const { id, runId } = input.params;
    await memberRun(context, id, runId);
    return toRunDetail(await runConversation(context, runId));
  }),
  runQuestions: os.runQuestions.handler(async ({ input, context }) => {
    const { id, runId } = input.params;
    await memberRun(context, id, runId);
    return {
      items: (await repo.questions.listQuestions(context.db, runId)).map(publicRunQuestion),
    };
  }),
  respondToRunQuestion: os.respondToRunQuestion.handler(async ({ input, context }) => {
    const { id, runId, requestId } = input.params;
    const businessId = requireUser(context).businessId;
    const access = await memberRun(context, id, runId);
    if (
      access.role === 'viewer' ||
      (access.role === 'member' && access.run.initiatedBy !== businessId)
    ) {
      return fail('FORBIDDEN', ANSWER_FORBIDDEN);
    }
    return answerRunQuestion(context, runId, requestId, input.body);
  }),
  runOutputs: os.runOutputs.handler(async ({ input, context }) => {
    const { id, runId } = input.params;
    await memberRun(context, id, runId);
    const detail = await runConversation(context, runId);
    const slug = await repo.agents.findAgentSlug(context.db, detail.conversation.agentId);
    const { limit, cursor } = input.query;
    if (slug === null) {
      if (cursor !== undefined) invalidCursor();
      return { items: [], nextCursor: null };
    }
    return listWorkspaceOutputs(context, {
      slug,
      conversationId: detail.conversation.id,
      limit,
      ...(cursor === undefined ? {} : { before: cursor }),
      runId,
    });
  }),
  runOutputContent: os.runOutputContent.handler(async ({ input, context }) => {
    const { id, runId } = input.params;
    const { file, data } = await readChannelRunOutput(context, id, runId, input.query.path);
    const preview = previewText(data, file.mediaType);
    if (!preview.ok) fail(preview.code, preview.message);
    return outputContentSchema.parse({ file, content: preview.content });
  }),
};
