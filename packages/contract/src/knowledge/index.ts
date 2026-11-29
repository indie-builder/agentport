import {
  basesContract,
  knowledgeBaseActivityItemSchema,
  knowledgeImageAssetSchema,
} from './bases.js';
import {
  chunksContract,
  documentsContract,
  foldersContract,
  knowledgeFolderSchema,
  knowledgeTagSchema,
  tagsContract,
  versionsContract,
} from './documents.js';
import { faqsContract, knowledgeFaqBatchProblemSchema, knowledgeFaqDocumentSchema } from './faq.js';
import {
  jobsContract,
  knowledgeModelProfileSchema,
  knowledgeSourceSchema,
  modelProfilesContract,
  sourcesContract,
} from './sources.js';
import {
  knowledgeWikiPageSchema,
  knowledgeWikiVersionSchema,
  wikiContract,
} from './wiki-search.js';

export type { KnowledgeBaseActivityItem, KnowledgeImageAsset } from './bases.js';
export {
  knowledgeBaseActivityItemSchema,
  knowledgeFaqBatchProblemSchema,
  knowledgeFaqDocumentSchema,
  knowledgeFolderSchema,
  knowledgeImageAssetSchema,
  knowledgeModelProfileSchema,
  knowledgeSourceSchema,
  knowledgeTagSchema,
  knowledgeWikiPageSchema,
  knowledgeWikiVersionSchema,
};

export const knowledgeContract = {
  bases: basesContract,
  folders: foldersContract,
  tags: tagsContract,
  documents: documentsContract,
  chunks: chunksContract,
  versions: versionsContract,
  sources: sourcesContract,
  wiki: wikiContract,
  faqs: faqsContract,
  jobs: jobsContract,
  modelProfiles: modelProfilesContract,
};

export type KnowledgeContract = typeof knowledgeContract;
