import type { KnowledgeBaseSettings } from '@agentport/shared';
import {
  KNOWLEDGE_EMBEDDING_DIMENSIONS,
  knowledgeBaseStatusSchema,
  knowledgeEmbeddingProtocolSchema,
  knowledgeModelProfileKindSchema,
} from '@agentport/shared';
import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import {
  createdAtCol,
  enumCol,
  fk,
  fkNull,
  idPk,
  inCheck,
  ownerCols,
  timestamps,
  tsNow,
} from './helpers.js';
import { servers } from './platform.js';

export const knowledgeModelProfiles = pgTable(
  'knowledge_model_profiles',
  {
    id: idPk(),
    kind: enumCol('kind', knowledgeModelProfileKindSchema.options).notNull(),
    name: text('name').notNull(),
    endpointUrl: text('endpoint_url').notNull(),
    model: text('model').notNull(),
    dimensions: integer('dimensions'),
    embeddingProtocol: enumCol('embedding_protocol', knowledgeEmbeddingProtocolSchema.options)
      .notNull()
      .default('openai'),
    imageInputEnabled: boolean('image_input_enabled').notNull().default(false),
    secretsEncrypted: text('secrets_encrypted'),
    enabled: boolean('enabled').notNull().default(true),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex('knowledge_model_profiles_kind_name_idx').on(t.kind, t.name),
    inCheck('knowledge_model_profiles_kind_check', t.kind, knowledgeModelProfileKindSchema.options),
    check(
      'knowledge_model_profiles_dimensions_check',
      sql`(${t.kind} = 'embedding' and ${t.dimensions} = ${sql.raw(String(KNOWLEDGE_EMBEDDING_DIMENSIONS))}) or (${t.kind} in ('rerank', 'asr') and ${t.dimensions} is null)`,
    ),
    inCheck(
      'knowledge_model_profiles_embedding_protocol_check',
      t.embeddingProtocol,
      knowledgeEmbeddingProtocolSchema.options,
    ),
    check(
      'knowledge_model_profiles_image_input_check',
      sql`${t.imageInputEnabled} = false or (${t.kind} = 'embedding' and ${t.embeddingProtocol} = 'cohere_v2' and ${t.model} = 'embed-v4.0')`,
    ),
    check(
      'knowledge_model_profiles_asr_fields_check',
      sql`${t.kind} <> 'asr' or (${t.embeddingProtocol} = 'openai' and ${t.imageInputEnabled} = false)`,
    ),
  ],
);

export const knowledgeBases = pgTable(
  'knowledge_bases',
  {
    id: idPk(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    status: enumCol('status', knowledgeBaseStatusSchema.options).notNull().default('active'),
    serverId: fk('server_id', () => servers.id),
    embeddingProfileId: fk('embedding_profile_id', () => knowledgeModelProfiles.id, 'restrict'),
    rerankProfileId: fkNull('rerank_profile_id', () => knowledgeModelProfiles.id),
    asrProfileId: fkNull('asr_profile_id', () => knowledgeModelProfiles.id, 'restrict'),
    settings: jsonb('settings').$type<KnowledgeBaseSettings>().notNull(),
    ...ownerCols(),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex('knowledge_bases_slug_idx').on(t.slug),
    uniqueIndex('knowledge_bases_server_idx').on(t.serverId),
    index('knowledge_bases_asr_profile_idx').on(t.asrProfileId),
    inCheck('knowledge_bases_status_check', t.status, knowledgeBaseStatusSchema.options),
  ],
);

export const knowledgeBasePins = pgTable(
  'knowledge_base_pins',
  {
    businessId: text('business_id').notNull(),
    baseId: fk('base_id', () => knowledgeBases.id),
    pinnedAt: tsNow('pinned_at'),
  },
  (t) => [
    uniqueIndex('knowledge_base_pins_pk').on(t.businessId, t.baseId),
    index('knowledge_base_pins_business_idx').on(t.businessId, t.pinnedAt.desc()),
  ],
);

export const knowledgeFolders = pgTable(
  'knowledge_folders',
  {
    id: idPk(),
    baseId: fk('base_id', () => knowledgeBases.id),
    parentId: fkNull('parent_id', (): AnyPgColumn => knowledgeFolders.id, 'cascade'),
    name: text('name').notNull(),
    path: text('path').notNull(),
    ...createdAtCol(),
  },
  (t) => [
    uniqueIndex('knowledge_folders_base_path_idx').on(t.baseId, t.path),
    index('knowledge_folders_base_parent_idx').on(t.baseId, t.parentId),
  ],
);

export const knowledgeTags = pgTable(
  'knowledge_tags',
  {
    id: idPk(),
    baseId: fk('base_id', () => knowledgeBases.id),
    name: text('name').notNull(),
    ...createdAtCol(),
  },
  (t) => [uniqueIndex('knowledge_tags_base_name_idx').on(t.baseId, t.name)],
);
