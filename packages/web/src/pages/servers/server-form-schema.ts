import {
  type ConnectorCatalogItem,
  type Server,
  type ServerInput,
  serverInputSchema,
} from '@agentport/shared';
import { z } from 'zod';
import { fieldErrors } from '../../lib/form.js';
import { parsePairs } from '../../lib/resource-form.js';
import type { Kind } from './shared.js';

function formatPairs(pairs: Record<string, string>): string {
  return Object.entries(pairs)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
}

export interface ServerFormValues {
  kind: Kind | null;
  name: string;
  description: string;
  command: string;
  args: string;
  url: string;
  baseUrl: string;
  pairs: string;
}

export const emptyServerForm: ServerFormValues = {
  kind: null,
  name: '',
  description: '',
  command: '',
  args: '',
  url: '',
  baseUrl: '',
  pairs: '',
};

export function buildServerInput(
  values: ServerFormValues,
  pairs: Record<string, string>,
): ServerInput {
  const common = { name: values.name, description: values.description };
  if (values.kind === 'stdio') {
    return {
      ...common,
      kind: 'stdio',
      command: values.command,
      args: values.args
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean),
      env: pairs,
    };
  }
  if (values.kind === 'http') {
    return { ...common, kind: 'http', url: values.url, headers: pairs };
  }
  return { ...common, kind: 'generated', baseUrl: values.baseUrl, headers: pairs };
}

export const serverFormSchema = z
  .object({
    kind: z.enum(['stdio', 'http', 'generated']).nullable(),
    name: z.string(),
    description: z.string(),
    command: z.string(),
    args: z.string(),
    url: z.string(),
    baseUrl: z.string(),
    pairs: z.string(),
  })
  .superRefine((values, ctx) => {
    if (!values.kind) return;
    let pairs: Record<string, string>;
    try {
      pairs = parsePairs(values.pairs, values.kind === 'stdio' ? 'env' : 'headers');
    } catch (error) {
      ctx.addIssue({
        code: 'custom',
        path: ['pairs'],
        message: error instanceof Error ? error.message : '请检查 KEY=value 格式',
      });
      return;
    }
    const parsed = serverInputSchema.safeParse(buildServerInput(values, pairs));
    if (parsed.success) return;
    for (const issue of parsed.error.issues) {
      ctx.addIssue({
        code: 'custom',
        path: issue.path as (string | number)[],
        message: Object.values(fieldErrors([issue]))[0] ?? issue.message,
      });
    }
  });

export function serverToForm(server: Server): ServerFormValues {
  if (server.kind === 'knowledge' || server.kind === 'data_domain') return emptyServerForm;
  const common = { kind: server.kind, name: server.name, description: server.description };
  switch (server.kind) {
    case 'stdio':
      return {
        ...emptyServerForm,
        ...common,
        command: server.command,
        args: server.args.join('\n'),
        pairs: formatPairs(server.env),
      };
    case 'http':
      return { ...emptyServerForm, ...common, url: server.url, pairs: formatPairs(server.headers) };
    case 'generated':
      return {
        ...emptyServerForm,
        ...common,
        baseUrl: server.baseUrl,
        pairs: formatPairs(server.headers),
      };
  }
}

export function catalogToForm(item: ConnectorCatalogItem): ServerFormValues {
  const common = { kind: item.kind, name: item.slug, description: item.description };
  if (item.kind === 'stdio') {
    return {
      ...emptyServerForm,
      ...common,
      command: item.command ?? '',
      args: (item.args ?? []).join('\n'),
    };
  }
  return { ...emptyServerForm, ...common, url: item.url ?? '' };
}
