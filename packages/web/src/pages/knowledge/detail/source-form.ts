import {
  knowledgeSourceConfigTypeSchema,
  knowledgeSourceRangeKindSchema,
  knowledgeSourceStatusSchema,
} from '@agentport/shared';
import { z } from 'zod';
import type { KnowledgeSource } from '../../../lib/api.js';
import {
  FIELD_KEYS,
  isAuthMode,
  type RangeKind,
  resolveCredential,
  SOURCE_ADAPTERS,
  type SourceFieldState,
  type SourceFormValues,
  sourceFieldRequired,
  visibleAdapterFields,
} from './source-adapters.js';
import {
  newRangeDraft,
  RANGE_EXTERNAL_LABELS,
  rangeIssue,
  seafilePathIssue,
} from './source-ranges.js';

const str = z.string();
const sourceFormBaseSchema = z.object({
  type: knowledgeSourceConfigTypeSchema,
  name: str,
  secret: str,
  fields: z.object({
    appId: str,
    baseUrl: str,
    email: str,
    cloudId: str,
    username: str,
    operatorUnionId: str,
    clientId: str,
  }),
  authMode: z.enum(['cloud_basic', 'cloud_scoped', 'dc_pat']),
  cron: str,
  syncDeletions: z.boolean(),
  status: knowledgeSourceStatusSchema,
  ranges: z.array(
    z.object({
      clientId: str,
      kind: knowledgeSourceRangeKindSchema,
      externalId: str,
      ref: str.nullable(),
      paths: z.array(str),
      enabled: z.boolean(),
    }),
  ),
});

export function createSourceFormSchema(editing: boolean, hasExistingSecret: boolean) {
  return sourceFormBaseSchema.superRefine((values, ctx) => {
    if (values.name.trim() === '') {
      ctx.addIssue({ code: 'custom', path: ['name'], message: '请填写来源名称' });
    }
    const credential = resolveCredential(values.type, values.authMode);
    if (credential !== null && !(editing && hasExistingSecret) && values.secret === '') {
      ctx.addIssue({ code: 'custom', path: ['secret'], message: `请填写 ${credential.label}` });
    }
    for (const spec of visibleAdapterFields(values.type, values.authMode)) {
      if (sourceFieldRequired(spec, values.authMode) && values.fields[spec.key].trim() === '') {
        ctx.addIssue({
          code: 'custom',
          path: ['fields', spec.key],
          message: `请填写 ${spec.label}`,
        });
      }
    }
    values.ranges.forEach((range, index) => {
      if (range.externalId.trim() === '') {
        ctx.addIssue({
          code: 'custom',
          path: ['ranges', index, 'externalId'],
          message: `请填写${RANGE_EXTERNAL_LABELS[range.kind]}`,
        });
      }
      if (values.type === 'gitlab' && !range.ref?.trim()) {
        ctx.addIssue({ code: 'custom', path: ['ranges', index, 'ref'], message: '请填写 Ref' });
      }
      if (values.type === 'seafile') {
        const pathError = seafilePathIssue(range.paths);
        if (pathError) {
          ctx.addIssue({ code: 'custom', path: ['ranges', index, 'paths'], message: pathError });
        }
      }
    });
    const overall = rangeIssue(values.type, values.ranges);
    if (overall) ctx.addIssue({ code: 'custom', path: ['ranges', 'root'], message: overall });
  });
}

export function createInitialSourceValues(source: KnowledgeSource | undefined): SourceFormValues {
  const fields = Object.fromEntries(
    FIELD_KEYS.map((k) => [k, typeof source?.config[k] === 'string' ? source.config[k] : '']),
  ) as SourceFieldState;
  return {
    type: source ? source.type : 'feishu_wiki',
    name: source?.name ?? '',
    secret: '',
    fields,
    authMode: isAuthMode(source?.config.authMode) ? source.config.authMode : 'cloud_basic',
    cron: source?.syncCron ?? '',
    syncDeletions: source?.config.syncDeletions === true,
    status: source?.status ?? 'active',
    ranges: source
      ? source.ranges.map(({ id, ...r }) => ({
          ...r,
          clientId: id,
          paths: r.kind === 'seafile_repo' && r.paths.length === 0 ? ['/'] : r.paths,
        }))
      : [newRangeDraft(SOURCE_ADAPTERS.feishu_wiki.rangeKinds[0] as RangeKind)],
  };
}
