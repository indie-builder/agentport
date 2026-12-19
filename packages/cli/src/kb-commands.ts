import type { AgentportClient } from '@agentport/sdk';
import { knowledgeDocumentStatusSchema } from '@agentport/shared';

import { errOut, out, outKv, outPage, printJson, printTable } from './io.js';

export interface KbCommandCtx {
  args: readonly string[];
  s: (key: string) => string | undefined;
  b: (key: string) => boolean;
  arr: (key: string) => string[];
  json: boolean;
  arg: (usage?: string) => string;
  c: AgentportClient;
}

export interface KbCommandDeps<TSpec> {
  apiCmd: (
    name: string,
    argUsage: string,
    summary: string,
    run: (ctx: KbCommandCtx) => Promise<number | void>,
    optSpec?: string,
  ) => TSpec;
  parseIntOpt: (raw: string | undefined, name: string, min: 0 | 1) => number | undefined;
  withSignal: <T>(fn: (signal: AbortSignal) => Promise<T>) => Promise<T>;
}

const truncate = (text: string, max = 96) => {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
};

export function buildKbCommands<TSpec>(deps: KbCommandDeps<TSpec>): readonly TSpec[] {
  const { apiCmd, parseIntOpt, withSignal } = deps;

  return [
    apiCmd(
      'kb list',
      '[--limit <n>] [--cursor <c>] [--all]',
      '列出当前 API token 可访问的知识库',
      async ({ s, b, json, c }) => {
        const query = { limit: parseIntOpt(s('limit'), '--limit', 1), cursor: s('cursor') };
        const page = b('all')
          ? await withSignal(async (signal) => {
              const items = [];
              for await (const item of c.knowledge.listBasesAutoPaging(query, { signal })) items.push(item);
              return { items, nextCursor: null };
            })
          : await c.knowledge.listBases(query);
        outPage(page, json, 'ID SLUG NAME STATUS UPDATED', (kb) => [kb.id, kb.slug, kb.name, kb.status, kb.updatedAt]);
      },
      'limit,cursor,all?',
    ),
    apiCmd(
      'kb search',
      '<query> [--base <id>] [--top-k <n>] [--no-rerank]',
      '在指定知识库或全部可访问知识库中检索内容',
      async ({ args, s, b, json, c }) => {
        const query = args.join(' ').trim();
        if (!query) throw new Error('用法: agentport kb search <query> [--base <id>] [--top-k <n>] [--no-rerank]');
        const baseId = s('base')?.trim();
        const topK = parseIntOpt(s('top-k'), '--top-k', 1);
        const rerank = b('no-rerank') ? false : undefined;
        const params = {
          query,
          ...(topK !== undefined && { topK }),
          ...(rerank !== undefined && { rerank }),
        };

        if (baseId) {
          const res = await c.knowledge.search(baseId, params);
          if (json) return printJson(res);
          for (const w of res.warnings) errOut(`warning: [${w.code}] ${w.message}`);
          if (res.hits.length === 0) return out('(无匹配结果)');
          printTable(
            'SCORE KIND TITLE SNIPPET',
            res.hits.map((h) => [h.score.toFixed(4), h.target.kind, h.title, truncate(h.quote)]),
          );
          return;
        }

        const res = await c.knowledge.searchAll(params);
        if (json) return printJson(res);
        for (const w of res.warnings) errOut(`warning: [${w.code}] ${w.message}`);
        if (res.hits.length === 0) return out('(无匹配结果)');
        printTable(
          'SCORE BASE KIND TITLE SNIPPET',
          res.hits.map((h) => [h.score.toFixed(4), h.baseName, h.kind, h.documentTitle, truncate(h.content)]),
        );
      },
      'base,top-k,no-rerank?',
    ),
    apiCmd(
      'kb docs',
      '<baseId> [--q <text>] [--status <s>] [--limit <n>] [--cursor <c>] [--all]',
      '列出指定知识库中的文档',
      async ({ arg, s, b, json, c }) => {
        const baseId = arg();
        const rawStatus = s('status');
        const parsedStatus = rawStatus !== undefined ? knowledgeDocumentStatusSchema.safeParse(rawStatus) : undefined;
        if (parsedStatus && !parsedStatus.success) {
          throw new Error(`无效的 --status "${rawStatus}"，可选: ${knowledgeDocumentStatusSchema.options.join(', ')}`);
        }
        const query = {
          q: s('q'),
          status: parsedStatus?.data,
          limit: parseIntOpt(s('limit'), '--limit', 1),
          cursor: s('cursor'),
        };
        const page = b('all')
          ? await withSignal(async (signal) => {
              const items = [];
              for await (const item of c.knowledge.listDocumentsAutoPaging(baseId, query, { signal })) items.push(item);
              return { items, nextCursor: null };
            })
          : await c.knowledge.listDocuments(baseId, query);
        outPage(page, json, 'ID TITLE KIND STATUS TAGS UPDATED', (d) => [
          d.id,
          d.title,
          d.contentKind,
          d.status,
          d.tags.join(',') || '-',
          d.updatedAt,
        ]);
      },
      'q,status,limit,cursor,all?',
    ),
    apiCmd(
      'kb ingest',
      '<baseId> --title <title> --file <path|-> [--folder <id>] [--tag <tag>]',
      '将本地文本或 Markdown 文件导入知识库并触发索引任务',
      async ({ arg, s, arr, json, c }) => {
        const baseId = arg();
        const title = s('title')?.trim();
        const filePath = s('file')?.trim();
        if (!title || !filePath) {
          throw new Error(
            '用法: agentport kb ingest <baseId> --title <title> --file <path|-> [--folder <id>] [--tag <tag>]',
          );
        }
        const content = filePath === '-' ? await Bun.stdin.text() : await Bun.file(filePath).text();
        if (!content.trim()) throw new Error('导入文件内容不能为空');
        const folderId = s('folder')?.trim();
        const tags = arr('tag')
          .map((t) => t.trim())
          .filter(Boolean);
        const res = await c.knowledge.createDocument(baseId, {
          title,
          content,
          ...(folderId !== undefined && { folderId }),
          ...(tags.length > 0 && { tags }),
        });
        outKv(res, json, { documentId: res.documentId, jobId: res.jobId });
      },
      'title,file,folder,tag*',
    ),
  ];
}
