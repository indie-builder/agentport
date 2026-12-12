import * as S from '@agentport/shared';
import { sql } from 'drizzle-orm';
import { type AnyPgColumn, check, integer, pgTable, text } from 'drizzle-orm/pg-core';

import * as H from './helpers.js';
import { servers } from './platform.js';

const { boolDef, createdAtCol, enumDef, enumReq, fk, fkNull, idPk, idx, inCheck, jsonReq } = H;
const { ownerCols, timestamps, tsNow, txt, txtDef, txts, uidx } = H;

export const knowledgeModelProfiles = pgTable(
  'knowledge_model_profiles',
  {
    id: idPk(),
    kind: enumReq('kind', S.knowledgeModelProfileKindSchema),
    ...txts('name endpointUrl model'),
    dimensions: integer('dimensions'),
    embeddingProtocol: enumDef('embedding_protocol', S.knowledgeEmbeddingProtocolSchema, 'openai'),
    imageInputEnabled: boolDef('image_input_enabled'),
    secretsEncrypted: text('secrets_encrypted'),
    enabled: boolDef('enabled', true),
    ...timestamps(),
  },
  (t) => [
    uidx('knowledge_model_profiles_kind_name_idx', [t.kind, t.name]),
    inCheck('knowledge_model_profiles_kind_check', t.kind, S.knowledgeModelProfileKindSchema),
    check(
      'knowledge_model_profiles_dimensions_check',
      sql`(${t.kind} = 'embedding' and ${t.dimensions} = ${sql.raw(String(S.KNOWLEDGE_EMBEDDING_DIMENSIONS))}) or (${t.kind} in ('rerank', 'asr') and ${t.dimensions} is null)`,
    ),
    inCheck(
      'knowledge_model_profiles_embedding_protocol_check',
      t.embeddingProtocol,
      S.knowledgeEmbeddingProtocolSchema,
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
    ...txts('slug name'),
    description: txtDef('description'),
    status: enumDef('status', S.knowledgeBaseStatusSchema, 'active'),
    serverId: fk('server_id', () => servers.id),
    embeddingProfileId: fk('embedding_profile_id', () => knowledgeModelProfiles.id, 'restrict'),
    rerankProfileId: fkNull('rerank_profile_id', () => knowledgeModelProfiles.id),
    asrProfileId: fkNull('asr_profile_id', () => knowledgeModelProfiles.id, 'restrict'),
    settings: jsonReq<S.KnowledgeBaseSettings>('settings'),
    ...ownerCols(),
    ...timestamps(),
  },
  (t) => [
    uidx('knowledge_bases_slug_idx', t.slug),
    uidx('knowledge_bases_server_idx', t.serverId),
    idx('knowledge_bases_asr_profile_idx', t.asrProfileId),
    inCheck('knowledge_bases_status_check', t.status, S.knowledgeBaseStatusSchema),
  ],
);

export const knowledgeBasePins = pgTable(
  'knowledge_base_pins',
  { businessId: txt('business_id'), baseId: fk('base_id', () => knowledgeBases.id), pinnedAt: tsNow('pinned_at') },
  (t) => [
    uidx('knowledge_base_pins_pk', [t.businessId, t.baseId]),
    idx('knowledge_base_pins_business_idx', [t.businessId, t.pinnedAt.desc()]),
  ],
);

export const knowledgeFolders = pgTable(
  'knowledge_folders',
  {
    id: idPk(),
    baseId: fk('base_id', () => knowledgeBases.id),
    parentId: fkNull('parent_id', (): AnyPgColumn => knowledgeFolders.id, 'cascade'),
    ...txts('name path'),
    ...createdAtCol(),
  },
  (t) => [
    uidx('knowledge_folders_base_path_idx', [t.baseId, t.path]),
    idx('knowledge_folders_base_parent_idx', [t.baseId, t.parentId]),
  ],
);

export const knowledgeTags = pgTable(
  'knowledge_tags',
  { id: idPk(), baseId: fk('base_id', () => knowledgeBases.id), name: txt('name'), ...createdAtCol() },
  (t) => [uidx('knowledge_tags_base_name_idx', [t.baseId, t.name])],
);
