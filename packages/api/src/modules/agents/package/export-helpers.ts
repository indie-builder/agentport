import { decryptSecrets, fail } from '@agentport/core';
import type { apiTools } from '@agentport/db';
import type { ApiToolInput, McpJsonArtifactEntry, PackageServer } from '@agentport/shared';
import { AGENT_PACKAGE_LIMITS, mcpEndpointPath, slugSchema } from '@agentport/shared';
import {
  assertLimit,
  managedPackageEntries,
  type RuleRow,
  type ServerRow,
  type StyleRow,
} from './shared.js';

function exportUrl(value: string): string {
  try {
    const url = new URL(value);
    if (!url.username && !url.password) return value;
    url.username = '';
    url.password = '';
    return url.toString();
  } catch {
    return value;
  }
}

export async function toExportedServer(
  row: ServerRow,
  key: string,
  tools: (typeof apiTools.$inferSelect)[] | undefined,
  selfUrl: string,
): Promise<PackageServer> {
  if (row.kind === 'knowledge' || row.kind === 'data_domain') {
    return managedPackageEntries(row, selfUrl).server;
  }
  const base = {
    name: row.name,
    description: row.description,
    secretKeys: row.secretsEncrypted
      ? Object.keys(await decryptSecrets(row.secretsEncrypted, key)).sort()
      : [],
  };
  if (row.kind === 'stdio') {
    const args = row.config.args;
    return {
      ...base,
      kind: 'stdio',
      command: typeof row.config.command === 'string' ? row.config.command : '',
      args: Array.isArray(args)
        ? args.filter((value): value is string => typeof value === 'string')
        : [],
    };
  }
  const raw = row.kind === 'generated' ? row.config.baseUrl : row.config.url;
  const url = exportUrl(typeof raw === 'string' ? raw : '');
  if (row.kind === 'http') return { ...base, kind: 'http', url };
  return {
    ...base,
    kind: 'generated',
    baseUrl: url,
    ...(tools === undefined
      ? {}
      : {
          tools: tools.map((tool): ApiToolInput & { enabled: boolean } => ({
            name: tool.name,
            description: tool.description,
            method: tool.method as ApiToolInput['method'],
            pathTemplate: tool.pathTemplate,
            inputSchema: tool.inputSchema,
            paramsIn: tool.paramsIn,
            enabled: tool.enabled,
            approvalMode: tool.approvalMode,
          })),
        }),
  };
}

export function toPreviewEntry(row: ServerRow, selfUrl: string): McpJsonArtifactEntry {
  if (row.kind === 'knowledge' || row.kind === 'data_domain') {
    return managedPackageEntries(row, selfUrl).mcpEntry;
  }
  if (row.kind === 'stdio') {
    const args = row.config.args;
    return {
      command: typeof row.config.command === 'string' ? row.config.command : '',
      args: Array.isArray(args)
        ? args.filter((value): value is string => typeof value === 'string')
        : [],
      env: {},
    };
  }
  if (row.kind === 'generated') {
    return {
      type: 'http',
      url: `${selfUrl.replace(/\/$/, '')}${mcpEndpointPath(row.id)}`,
      headers: {},
    };
  }
  return {
    type: 'http',
    url: exportUrl(typeof row.config.url === 'string' ? row.config.url : ''),
    headers: {},
  };
}

export function toPortableRules(rows: RuleRow[]) {
  return rows.map((row) => ({ slug: row.slug, content: row.content, globs: row.globs }));
}

export function toPortableStyles(rows: StyleRow[]) {
  return rows.map((row) => ({
    slug: row.slug,
    description: row.description,
    keepCodingInstructions: row.keepCodingInstructions,
    body: row.body,
    isSelected: row.isSelected,
  }));
}

export function assertDefinitionLimits(
  rules: RuleRow[],
  styles: StyleRow[],
  owner: string,
  path: string,
): void {
  assertLimit(
    rules.length,
    AGENT_PACKAGE_LIMITS.rules,
    `「${owner}」的规则超过 ${AGENT_PACKAGE_LIMITS.rules} 条，请减少后重试`,
    'CONFLICT',
  );
  assertLimit(
    styles.length,
    AGENT_PACKAGE_LIMITS.outputStyles,
    `「${owner}」的输出风格超过 ${AGENT_PACKAGE_LIMITS.outputStyles} 个，请减少后重试`,
    'CONFLICT',
  );
  for (const [label, entries] of [
    ['规则', rules],
    ['输出风格', styles],
  ] as const) {
    const slugs = new Set<string>();
    for (const entry of entries) {
      if (!slugSchema.safeParse(entry.slug).success || slugs.has(entry.slug)) {
        fail('INVALID_INPUT', `${owner} 的${label}必须使用合法、唯一的 slug`, {
          path: `${path}/${entry.slug}`,
        });
      }
      slugs.add(entry.slug);
    }
  }
}
