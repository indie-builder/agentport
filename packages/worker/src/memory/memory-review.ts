import { hashMcpToken } from '@agentport/core';
import { type Database, repo, schema } from '@agentport/db';
import { errorText, memoryReviewProposalSchema, redactSecrets } from '@agentport/shared';
import { eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import { resolveAgentExecutionConfig } from '../agent-snapshot.js';
import { type Config, loadConfig } from '../config.js';
import { checkOutboundPolicy } from '../content-policy.js';
import { createWorkerLogger } from '../logger.js';
import { resolveProviderUpstreams } from '../model-providers.js';
import type { ModelProxy } from '../model-proxy.js';
import {
  type OneShotQueryFn,
  type OneShotSpend,
  runTimedStructuredOneShot,
} from '../one-shot-sdk.js';
import { watchRunCancel } from '../runner-redis.js';
import { modelProxyUpstream } from '../upstream.js';
import {
  buildMemoryReviewPrompt,
  finishMemoryReviewRun,
  loadSnapshot,
  validateEvidence,
  validateProposalSize,
} from './memory-review-domain.js';

export type MemoryReviewQueryFn = OneShotQueryFn;

class MemoryReviewCancelled extends Error {}

export async function executeMemoryReview(
  db: Database,
  input: { runId: string; redisUrl: string; signal: AbortSignal },
  deps: {
    config?: Config;
    queryFn?: MemoryReviewQueryFn;
    logger?: Logger;
    modelProxy?: Pick<ModelProxy, 'localUrl' | 'issueToken' | 'revokeToken'>;
  } = {},
): Promise<void> {
  const [run] = await db
    .select({
      trigger: schema.agentRuns.trigger,
      agentId: schema.agentRuns.agentId,
      model: schema.agentRuns.model,
      agentVersion: schema.agentRuns.agentVersion,
      definitionSnapshot: schema.agentRuns.definitionSnapshot,
    })
    .from(schema.agentRuns)
    .where(eq(schema.agentRuns.id, input.runId))
    .limit(1);
  if (!run) throw new Error(`run ${input.runId} not found`);
  if (run.trigger !== 'review') throw new Error(`run ${input.runId} 不是记忆审核`);

  const controller = new AbortController();
  let termination: 'cancel' | 'shutdown' | 'timeout' | null = null;
  let timeout: NodeJS.Timeout | undefined;
  const terminate = (cause: Exclude<typeof termination, null>) => {
    if (termination !== null) return;
    termination = cause;
    if (timeout !== undefined) clearTimeout(timeout);
    controller.abort();
  };
  const onShutdown = () => terminate('shutdown');
  input.signal.addEventListener('abort', onShutdown, { once: true });
  if (input.signal.aborted) onShutdown();

  let unwatch: (() => Promise<void>) | undefined;
  let spend: OneShotSpend | null = null;
  let status: 'succeeded' | 'failed' | 'cancelled' = 'succeeded';
  let error: string | null = null;

  try {
    try {
      if (controller.signal.aborted) throw new MemoryReviewCancelled();

      const review = await repo.memoryReviews.find(db, input.runId);
      if (!review) throw new Error('记忆审核记录不存在');
      const sources = await Promise.all(
        review.sources.map(async ({ conversationId }) => {
          const [conversation, approval] = await Promise.all([
            repo.chat.getConversation(db, conversationId),
            repo.security.getApprovedPolicyApprovalForConversation(db, conversationId),
          ]);
          if (conversation === null) throw new Error('记忆审核来源会话不存在');
          return { agentId: conversation.agentId, destination: approval?.destination ?? null };
        }),
      );
      const [destination = null, ...destinations] = sources.map((source) => source.destination);
      if (destinations.some((other) => other !== destination)) {
        throw new Error('记忆审核来源会话的审批目的地不一致');
      }

      const { effectiveAgent } = await resolveAgentExecutionConfig(db, run);
      const model = effectiveAgent.model;
      const maxTurns = effectiveAgent.maxTurns;
      const maxBudgetUsd = Number(effectiveAgent.maxBudgetUsd);
      const timeoutMs = effectiveAgent.timeoutMs;

      const snapshot = await loadSnapshot(db, review.sources);
      const messagesById = new Map(snapshot.map((message) => [message.id, message]));

      unwatch = await watchRunCancel(
        input.redisUrl,
        input.runId,
        () => terminate('cancel'),
        deps.logger,
      );
      if (controller.signal.aborted) throw new MemoryReviewCancelled();

      timeout = setTimeout(() => terminate('timeout'), timeoutMs);
      timeout.unref();

      const prompt = buildMemoryReviewPrompt({
        target: review.target,
        before: review.before,
        instruction: review.instruction,
        snapshot,
      });
      const config = deps.config ?? loadConfig();
      const logger = deps.logger ?? createWorkerLogger(config);
      let outboundText = JSON.stringify(prompt);
      for (const agentId of new Set([run.agentId, ...sources.map((source) => source.agentId)])) {
        const checked = await checkOutboundPolicy(db, logger, {
          agentId,
          runId: input.runId,
          text: outboundText,
          originalText: prompt,
          sourceId: `memory-review:${input.runId}`,
        });
        if (checked.blocked) throw new Error('记忆审核提示词被出站内容策略拦截');
        outboundText = checked.text;
      }

      const upstreams = await resolveProviderUpstreams(
        db,
        config,
        model,
        input.runId,
        modelProxyUpstream(config.ANTHROPIC_BASE_URL || undefined, false),
      );
      if (upstreams.routed && upstreams.blocked) {
        throw new Error('记忆审核无法使用模型供应商或审批目的地');
      }
      if (controller.signal.aborted) throw new MemoryReviewCancelled();

      let envOverrides: Record<string, string> | undefined;
      if (deps.modelProxy) {
        const token = deps.modelProxy.issueToken(input.runId);
        await repo.runs.setRunModelTokenHash(db, input.runId, hashMcpToken(token));
        envOverrides = {
          ANTHROPIC_BASE_URL: deps.modelProxy.localUrl,
          ANTHROPIC_AUTH_TOKEN: token,
          ANTHROPIC_API_KEY: '',
        };
      } else if (upstreams.routed) {
        const [provider] = upstreams.providers;
        envOverrides = {
          ANTHROPIC_BASE_URL: provider.baseUrl.toString(),
          ANTHROPIC_AUTH_TOKEN: provider.credential,
          ANTHROPIC_API_KEY: '',
        };
      }
      if (controller.signal.aborted) throw new MemoryReviewCancelled();

      const result = await runTimedStructuredOneShot({
        prompt: JSON.parse(outboundText) as string,
        model,
        anthropicBaseUrl: config.ANTHROPIC_BASE_URL,
        maxTurns,
        maxBudgetUsd,
        schema: memoryReviewProposalSchema,
        tempPrefix: 'pace-memory-review-',
        signal: controller.signal,
        ...(envOverrides === undefined ? {} : { envOverrides }),
        ...(deps.queryFn === undefined ? {} : { queryFn: deps.queryFn }),
      });
      spend = result.spend;
      if (!result.ok) {
        if (result.reason === 'aborted') throw new MemoryReviewCancelled();
        throw new Error(result.message);
      }

      validateEvidence(result.data, messagesById);
      validateProposalSize(review.target, review.before, result.data);

      const stored = await repo.memoryReviews.updateProposal(db, input.runId, result.data);
      if (!stored) throw new Error('记忆审核记录不存在，提案未保存');
    } catch (err) {
      const message = errorText(err);
      const cancelled =
        termination === 'cancel' ||
        termination === 'shutdown' ||
        (termination === null &&
          (controller.signal.aborted || err instanceof MemoryReviewCancelled));
      status = cancelled ? 'cancelled' : 'failed';
      error =
        termination === 'timeout'
          ? '记忆提案生成超时'
          : termination === 'shutdown'
            ? 'worker 关停'
            : termination === 'cancel' || cancelled
              ? 'cancelled'
              : redactSecrets(message);
    }
    await finishMemoryReviewRun(db, input.runId, status, spend, error, deps.logger);
  } finally {
    input.signal.removeEventListener('abort', onShutdown);
    if (timeout !== undefined) clearTimeout(timeout);
    deps.modelProxy?.revokeToken(input.runId);
    await repo.runs.setRunModelTokenHash(db, input.runId, null).catch(() => undefined);
    controller.abort();
    await unwatch?.();
  }
}
