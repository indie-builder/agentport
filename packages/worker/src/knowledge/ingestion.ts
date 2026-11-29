import { runCleanup } from './ingestion/cleanup.js';
import { runIngest } from './ingestion/ingest.js';
import { runReindex } from './ingestion/reindex.js';
import { runSourceProbe, runSync } from './ingestion/sync-runner.js';
import type { KnowledgeDeps, KnowledgeJobResult, KnowledgeJobRow } from './ingestion/types.js';
import { runKnowledgeSummary } from './summary.js';
import { runKnowledgeTagging } from './tagging.js';
import { runWikiGenerate } from './wiki.js';

export {
  describeKnowledgeError,
  isRetryableKnowledgeError,
  KnowledgeCancelled,
} from './ingestion/errors.js';
export { runIngest } from './ingestion/ingest.js';
export type {
  ChunkDraft,
  ConnectorNetwork,
  KnowledgeConnector,
  KnowledgeDeps,
  KnowledgeJobResult,
  SourceItem,
} from './ingestion/types.js';

type KnowledgeJobHandler = (
  deps: KnowledgeDeps,
  job: KnowledgeJobRow,
  signal: AbortSignal,
) => Promise<KnowledgeJobResult | undefined>;

const summarySdkDeps = (deps: KnowledgeDeps, signal: AbortSignal) => ({
  db: deps.db,
  config: {
    KNOWLEDGE_DIR: deps.knowledgeDir,
    KNOWLEDGE_SUMMARY_MODEL: deps.summaryModel,
    ANTHROPIC_BASE_URL: deps.anthropicBaseUrl,
  },
  signal,
  ...(deps.queryFn === undefined ? {} : { queryFn: deps.queryFn }),
});

const KNOWLEDGE_JOB_HANDLERS: Record<KnowledgeJobRow['type'], KnowledgeJobHandler> = {
  ingest: async (deps, job, signal) => {
    await runIngest(deps, job, signal);
    return undefined;
  },
  reindex: async (deps, job, signal) => {
    await runReindex(deps, job, signal);
    return undefined;
  },
  sync: async (deps, job, signal) => ({ result: await runSync(deps, job, signal) }),
  source_probe: async (deps, job, signal) => ({
    probeResult: await runSourceProbe(deps, job, signal),
  }),
  cleanup: async (deps, job, signal) => {
    await runCleanup(deps, job, signal);
    return undefined;
  },
  wiki_generate: async (deps, job, signal) => {
    await runWikiGenerate(job, {
      db: deps.db,
      config: {
        KNOWLEDGE_DIR: deps.knowledgeDir,
        KNOWLEDGE_WIKI_MODEL: deps.wikiModel,
        ANTHROPIC_BASE_URL: deps.anthropicBaseUrl,
      },
      signal,
      ...(deps.queryFn === undefined ? {} : { queryFn: deps.queryFn }),
    });
    return undefined;
  },
  summary: async (deps, job, signal) => {
    await runKnowledgeSummary(job, summarySdkDeps(deps, signal));
    return undefined;
  },
  tag_generate: async (deps, job, signal) => {
    await runKnowledgeTagging(job, summarySdkDeps(deps, signal));
    return undefined;
  },
};

export async function runKnowledgeJob(
  deps: KnowledgeDeps,
  job: KnowledgeJobRow,
  signal: AbortSignal,
): Promise<KnowledgeJobResult | undefined> {
  return KNOWLEDGE_JOB_HANDLERS[job.type](deps, job, signal);
}
