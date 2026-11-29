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

export type KnowledgeContract = {
  bases: typeof basesContract;
  folders: typeof foldersContract;
  tags: typeof tagsContract;
  documents: typeof documentsContract;
  chunks: typeof chunksContract;
  versions: typeof versionsContract;
  sources: typeof sourcesContract;
  wiki: typeof wikiContract;
  faqs: typeof faqsContract;
  jobs: typeof jobsContract;
  modelProfiles: typeof modelProfilesContract;
};

export const knowledgeContract: KnowledgeContract = {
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
