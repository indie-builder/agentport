import { KNOWLEDGE_BASE_DISABLED_MESSAGE } from '@agentport/core';
import { repo } from '@agentport/db';
import type { KnowledgeListResult, KnowledgeReadResult } from '@agentport/shared';
import {
  knowledgeListInputSchema,
  knowledgeReadImageInputSchema,
  knowledgeReadInputSchema,
  knowledgeSearchQuerySchema,
} from '@agentport/shared';
import type { CallToolResult, McpHttpHandler } from '@modelcontextprotocol/server';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { toolError } from '../../lib/mcp.js';
import { listReadable } from './mcp-list.js';
import { KnowledgeReadError, readKnowledgeTarget } from './mcp-read.js';
import {
  KnowledgeReadImageError,
  type KnowledgeServerInput,
  readKnowledgeImage,
} from './read-image.js';
import { type SearchKnowledgeResult, searchKnowledge } from './retrieval.js';

export { readKnowledgeTarget };

const baseIdArg = z.object({
  baseId: z
    .string()
    .optional()
    .describe('Must be the bound knowledge base ID; other bases are rejected.'),
});

const knowledgeSearchToolInputSchema = knowledgeSearchQuerySchema
  .omit({ diagnostics: true })
  .extend(baseIdArg.shape);
const knowledgeReadToolInputSchema = knowledgeReadInputSchema.extend(baseIdArg.shape);
const knowledgeListToolInputSchema = knowledgeListInputSchema.extend(baseIdArg.shape);
const knowledgeReadImageToolInputSchema = knowledgeReadImageInputSchema.extend(baseIdArg.shape);

function jsonResult(value: SearchKnowledgeResult | KnowledgeReadResult | KnowledgeListResult): {
  content: Array<{ type: 'text'; text: string }>;
} {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
}

export function buildKnowledgeServer(input: KnowledgeServerInput): McpHttpHandler {
  return createMcpHandler(async () => {
    const server = new McpServer({ name: `kb-${input.baseId}`, version: '1.0.0' });
    const base = await repo.knowledge.getBase(input.db, input.baseId);
    const baseActive = base?.status === 'active';
    const imageProcessingEnabled = base?.settings.imageProcessing?.enabled === true;

    const guard = (requested: string | undefined): CallToolResult | null => {
      if (!baseActive) return toolError('BASE_DISABLED', KNOWLEDGE_BASE_DISABLED_MESSAGE);
      if (requested !== undefined && requested !== input.baseId) {
        return toolError('BASE_MISMATCH', '只能访问当前绑定的知识库');
      }
      return null;
    };

    const runRead = async (
      requestedBaseId: string | undefined,
      fn: () => Promise<CallToolResult>,
    ): Promise<CallToolResult> => {
      const denied = guard(requestedBaseId);
      if (denied) return denied;
      try {
        return await fn();
      } catch (err) {
        if (err instanceof KnowledgeReadError || err instanceof KnowledgeReadImageError) {
          return toolError(err.code, err.message);
        }
        throw err;
      }
    };

    server.registerTool(
      'knowledge_search',
      {
        description:
          'Search the knowledge base bound to this connection and return cited chunks. Use it for factual questions the bound documents, FAQs or wiki pages may answer; it cannot reach any other base. Results carry hits with citations, a degraded flag and warnings when retrieval fell back, and directAnswer when an FAQ answers directly.',
        inputSchema: knowledgeSearchToolInputSchema,
      },
      async ({ baseId, ...query }, ctx) => {
        const denied = guard(baseId);
        if (denied) return denied;
        const result = await searchKnowledge(
          input.db,
          input.baseId,
          { ...query, diagnostics: false },
          { secretKey: input.secretKey, signal: input.signal ?? ctx.mcpReq.signal },
        );
        return jsonResult({
          hits: result.hits,
          degraded: result.degraded,
          warnings: result.warnings,
          directAnswer: result.directAnswer,
        });
      },
    );

    server.registerTool(
      'knowledge_read',
      {
        description:
          'Read the current readable version of one document, FAQ or published wiki page as markdown. Use it when a search hit is not enough. Long content is paged with offset (Unicode code-point index) and limit; the result carries nextOffset while more remains. Only targets readable from the bound base can be read; anything else fails with an error.',
        inputSchema: knowledgeReadToolInputSchema,
      },
      async ({ baseId, ...readInput }) =>
        runRead(baseId, async () => jsonResult(await readKnowledgeTarget(input, readInput))),
    );

    server.registerTool(
      'knowledge_list',
      {
        description:
          'List readable documents, FAQs and published wiki pages in the knowledge base bound to this connection. Use it to discover what exists before searching, or to find IDs for knowledge_read. Filter by kinds; page with cursor and limit. A disabled base fails with BASE_DISABLED, and another base ID is rejected.',
        inputSchema: knowledgeListToolInputSchema,
      },
      async ({ baseId, ...listInput }) =>
        runRead(baseId, async () =>
          jsonResult(await listReadable(input.db, input.baseId, listInput)),
        ),
    );

    if (imageProcessingEnabled) {
      server.registerTool(
        'knowledge_read_image',
        {
          description:
            'Read one image hit returned by knowledge_search. format=description (default) returns the stored OCR/caption text as JSON; format=image returns the original image plus its JSON metadata for vision models. chunkId must come from a prior search hit. Only available when image processing is enabled on the base; invalid parameters fail with an error.',
          inputSchema: knowledgeReadImageToolInputSchema,
        },
        async ({ baseId, ...imageInput }, ctx) =>
          runRead(baseId, async () => {
            const { result, image } = await readKnowledgeImage(
              { ...input, signal: input.signal ?? ctx.mcpReq.signal },
              imageInput,
            );
            const content: CallToolResult['content'] = [
              { type: 'text', text: JSON.stringify(result) },
              ...(image
                ? [{ type: 'image' as const, data: image.data, mimeType: image.mimeType }]
                : []),
            ];
            return { content };
          }),
      );
    }

    return server;
  });
}
