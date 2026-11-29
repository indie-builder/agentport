import { mkdir } from 'node:fs/promises';
import { KNOWLEDGE_DOCUMENT_MISSING_MESSAGE } from '@agentport/core';
import { type Database, repo } from '@agentport/db';
import { DOCUMENT_UNREADABLE_MESSAGE } from '@agentport/shared';
import {
  type Options,
  query,
  type SDKMessage,
  type SDKResultSuccess,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import {
  hermeticQueryOptions,
  type OneShotSdkOutcome,
  requireOneShotSuccess,
  runOneShotSdkQuery,
} from '../one-shot-sdk.js';
import { KnowledgeCancelled } from './ingestion/errors.js';

export type SdkQueryFn<TPrompt extends string | AsyncIterable<SDKUserMessage> = string> = (params: {
  prompt: TPrompt;
  options: Options;
}) => AsyncGenerator<SDKMessage, void>;

export async function resolveReadableKnowledgeDoc(
  db: Database,
  input: {
    baseId: string;
    documentId: string;
    requestedVersionId?: string | undefined;
    disabledMessage: string;
    noVersionMessage: string;
    versionMismatchMessage: string;
    onVersionError?: (versionId: string, message: string) => Promise<unknown>;
  },
) {
  const document = await repo.knowledge.getDocument(db, input.documentId);
  if (!document || document.baseId !== input.baseId) {
    throw new Error(KNOWLEDGE_DOCUMENT_MISSING_MESSAGE);
  }
  if (document.status === 'disabled' || document.disabledReason !== null) {
    throw new Error(input.disabledMessage);
  }
  if (!document.currentVersionId) throw new Error(input.noVersionMessage);
  const versionId = input.requestedVersionId ?? document.currentVersionId;
  const failVersion = async (message: string): Promise<never> => {
    await input.onVersionError?.(versionId, message);
    throw new Error(message);
  };
  if (!(await repo.knowledge.isDocumentReadable(db, document.id))) {
    return failVersion(DOCUMENT_UNREADABLE_MESSAGE);
  }
  if (
    input.requestedVersionId !== undefined &&
    document.currentVersionId !== input.requestedVersionId
  ) {
    return failVersion(input.versionMismatchMessage);
  }
  return { document, versionId, failVersion };
}

export async function runKnowledgeOneShot<
  TPrompt extends string | AsyncIterable<SDKUserMessage> = string,
>(input: {
  signal: AbortSignal;
  cwd: string;
  createDir?: boolean;
  prompt: TPrompt;
  model: string;
  anthropicBaseUrl: string | undefined;
  maxTurns: number;
  maxBudgetUsd: number;
  queryFn?: SdkQueryFn<TPrompt> | undefined;
  mcpServers?: Options['mcpServers'];
  allowedTools?: string[];
  outputFormat?: Options['outputFormat'];
  onSuccessFrame?: (message: SDKResultSuccess) => void;
}): Promise<OneShotSdkOutcome> {
  if (input.createDir) await mkdir(input.cwd, { recursive: true, mode: 0o700 });
  const runQuery = input.queryFn ?? query;
  return runOneShotSdkQuery({
    signal: input.signal,
    cwd: input.cwd,
    create: (controller) =>
      runQuery({
        prompt: input.prompt,
        options: hermeticQueryOptions({
          model: input.model,
          cwd: input.cwd,
          anthropicBaseUrl: input.anthropicBaseUrl,
          maxTurns: input.maxTurns,
          maxBudgetUsd: input.maxBudgetUsd,
          abortController: controller,
          ...(input.mcpServers ? { mcpServers: input.mcpServers } : {}),
          ...(input.allowedTools ? { allowedTools: input.allowedTools } : {}),
          ...(input.outputFormat ? { outputFormat: input.outputFormat } : {}),
        }),
      }),
    ...(input.onSuccessFrame ? { onSuccessFrame: input.onSuccessFrame } : {}),
  });
}

export async function requireKnowledgeOneShot(
  input: Parameters<typeof runKnowledgeOneShot<string>>[0],
): Promise<void> {
  const outcome = await runKnowledgeOneShot({ ...input, createDir: true });
  requireOneShotSuccess(outcome, () => new KnowledgeCancelled());
}
