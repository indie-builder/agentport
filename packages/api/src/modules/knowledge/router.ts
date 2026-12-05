import type { KnowledgeContract } from '@agentport/contract/knowledge';
import type { Router } from '@orpc/server';
import type { RequestContext } from '../../http/context.js';
import {
  baseHandlers,
  folderHandlers,
  jobHandlers,
  modelProfileHandlers,
  tagHandlers,
} from './bases.js';
import { authBase, depsOf, os } from './common.js';
import { baseDocHandlers, chunkHandlers, documentHandlers, versionHandlers } from './documents.js';
import { baseFaqHandlers, faqHandlers } from './faq.js';
import { baseManualBatchHandlers, documentManualHandlers } from './manual-batch.js';
import { evaluateBase } from './retrieval.js';
import { baseSourceHandlers, sourceHandlers } from './sources.js';
import { baseWikiHandlers, wikiHandlers } from './wiki.js';

export const knowledgeRouter: Router<KnowledgeContract, RequestContext> = os.router({
  bases: {
    ...baseHandlers,
    ...baseDocHandlers,
    ...baseManualBatchHandlers,
    ...baseSourceHandlers,
    ...baseWikiHandlers,
    ...baseFaqHandlers,
    evaluate: os.bases.evaluate.handler(async ({ input, context }) =>
      evaluateBase(
        depsOf(context),
        await authBase(context, input.params.id, 'knowledge.execute'),
        input.body,
      ),
    ),
  },
  folders: folderHandlers,
  tags: tagHandlers,
  documents: { ...documentHandlers, ...documentManualHandlers },
  chunks: chunkHandlers,
  versions: versionHandlers,
  sources: sourceHandlers,
  wiki: wikiHandlers,
  faqs: faqHandlers,
  jobs: jobHandlers,
  modelProfiles: modelProfileHandlers,
});
