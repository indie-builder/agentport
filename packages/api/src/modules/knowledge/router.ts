import type { KnowledgeContract } from '@agentport/contract/knowledge';
import type { ContractedRouter } from '@orpc/server';

import { resourceAccessFilter } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { baseHandlers, folderHandlers, jobHandlers, modelProfileHandlers, tagHandlers } from './bases.js';
import { authBase, os } from './common.js';
import { baseDocHandlers, chunkHandlers, documentHandlers, versionHandlers } from './documents.js';
import { baseFaqHandlers, faqHandlers } from './faq.js';
import { baseManualBatchHandlers, documentManualHandlers } from './manual-batch.js';
import { evaluateBase, searchMultiBase } from './retrieval.js';
import { baseSourceHandlers, sourceHandlers } from './sources.js';
import { baseWikiHandlers, wikiHandlers } from './wiki.js';

export const knowledgeRouter: ContractedRouter<KnowledgeContract, RequestContext> = os.router({
  bases: {
    ...baseHandlers,
    ...baseDocHandlers,
    ...baseManualBatchHandlers,
    ...baseSourceHandlers,
    ...baseWikiHandlers,
    ...baseFaqHandlers,
    searchMultiBase: os.bases.searchMultiBase.handler(async ({ input, context }) => {
      const access = await resourceAccessFilter(context, 'knowledge.execute', 'knowledge_base', 'read');
      return searchMultiBase(context.db, input.body, { secretKey: context.config.APP_SECRET_KEY, access });
    }),
    evaluate: os.bases.evaluate.handler(async ({ input, context }) =>
      evaluateBase(context, await authBase(context, input.params.id, 'knowledge.execute'), input.body),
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
