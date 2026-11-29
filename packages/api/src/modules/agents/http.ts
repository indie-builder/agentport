import { fail, NOT_FOUND_MESSAGES, notFound } from '@agentport/core';
import { repo, schema } from '@agentport/db';
import {
  AGENT_PACKAGE_MAX_BYTES,
  AGENT_PACKAGE_MAX_ENTRIES,
  AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES,
  INDEX_FILE_NAME,
  idParams,
} from '@agentport/shared';
import { inArray } from 'drizzle-orm';
import type { Hono } from 'hono';
import { z } from 'zod';
import {
  authorize,
  authorizeObject,
  authorizeResourceAccess,
  requireUser,
} from '../../http/access.js';
import { attachmentResponse } from '../../http/attachment.js';
import { requestBodyLimit } from '../../http/body-limit.js';
import type { HttpEnv, RequestContext } from '../../http/context.js';
import { requestContext } from '../../http/context.js';
import { access } from '../../http/middleware.js';
import { agentImportQuerySchema } from '../../http/native-schemas.js';
import { loadOrNotFound, readZipUpload, zipDownloadResponse } from '../../http/route-helpers.js';
import { encodeZipArchive, readZipArchive } from '../../lib/package-zip.js';
import { withMemoryTargetLock } from '../memory/changes.js';
import { listMemoryFiles, readMemoryFile } from '../memory/memory-files.js';
import { authorizeAgent, authorizedAgent } from './access.js';
import {
  buildAgentPackage,
  type PackageResourceAuthorization,
  packAgentPackage,
  parseAgentPackage,
} from './package.js';
import { importAgent } from './use-cases.js';
import { renderAgentWorkspace } from './workspace.js';

const subAgentFileParams = z.object({ id: z.string().min(1), childId: z.string().min(1) });
const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
const packageResourcePermissions = {
  server: 'servers.read',
  skill: 'skills.read',
  plugin: 'plugins.read',
  runtime_environment: 'runtime_environments.read',
} as const;

async function authorizePackageResource(
  context: RequestContext,
  resource: PackageResourceAuthorization,
): Promise<void> {
  await authorizeResourceAccess(
    context,
    packageResourcePermissions[resource.kind],
    { ...resource, level: 'read' },
    '专家包引用的资源不存在或无权访问',
  );
}

export function registerAgentsHttp(app: Hono<HttpEnv>): void {
  app.post(
    '/api/import/agents',
    access({ kind: 'permission', permissionId: 'agents.import' }),
    requestBodyLimit(AGENT_PACKAGE_MAX_BYTES),
    async (c) => {
      const context = requestContext(c);
      const bytes = await readZipUpload(c.req.raw, AGENT_PACKAGE_MAX_BYTES);
      const archive = await readZipArchive(bytes, {
        maxEntries: AGENT_PACKAGE_MAX_ENTRIES,
        maxUncompressedBytes: AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES,
        maxArchiveBytes: AGENT_PACKAGE_MAX_BYTES,
      });
      const files = new Map<string, string>();
      const executables = new Map<string, boolean>();
      for (const [path, entry] of archive) {
        try {
          files.set(path, strictUtf8.decode(entry.data));
        } catch {
          fail('INVALID_INPUT', `「${path}」不是 UTF-8 文本；专家包只支持文本资源`, { path });
        }
        executables.set(path, entry.executable);
      }
      const query = agentImportQuerySchema.parse(c.req.query());
      const parsed = parseAgentPackage(files, {
        ...(query.slug === undefined ? {} : { slug: query.slug }),
        ...(query.name === undefined ? {} : { name: query.name }),
        executables,
      });
      const principal = requireUser(context);
      await authorize(context, 'agents.create', { createdBy: principal.businessId });
      const serverNames = [...new Set(parsed.servers.map((entry) => entry.name))];
      if (serverNames.length > 0) {
        const existing = await context.db
          .select({ name: schema.servers.name })
          .from(schema.servers)
          .where(inArray(schema.servers.name, serverNames));
        if (existing.length < serverNames.length) await authorize(context, 'servers.create');
      }
      const skillSlugs = [...new Set(parsed.skills.map((entry) => entry.slug))];
      if (skillSlugs.length > 0) {
        const existing = await context.db
          .select({ slug: schema.skills.slug })
          .from(schema.skills)
          .where(inArray(schema.skills.slug, skillSlugs));
        if (existing.length < skillSlugs.length) await authorize(context, 'skills.create');
      }
      if (query.runtimeEnvironmentId !== undefined) {
        await authorize(context, 'runtime_environments.read');
      }
      const response = await importAgent(
        {
          db: context.db,
          log: context.log,
          actor: principal.businessId,
          requestId: context.requestId,
        },
        parsed,
        {
          nodeEnv: context.config.NODE_ENV,
          selfUrl: context.config.SELF_URL,
          businessId: principal.businessId,
          privateHostAllowlist: context.config.GENERATED_PRIVATE_HOST_ALLOWLIST,
          ...(query.runtimeEnvironmentId === undefined
            ? {}
            : { runtimeEnvironmentId: query.runtimeEnvironmentId }),
        },
        { authorizeResource: (resource) => authorizePackageResource(context, resource) },
      );
      return c.json(response, 201);
    },
  );
  app.get(
    '/api/export/agents/:id',
    access({ kind: 'permission', permissionId: 'agents.export' }),
    async (c) => {
      const context = requestContext(c);
      const { id } = idParams.parse(c.req.param());
      const row = loadOrNotFound(await repo.agents.getAgent(context.db, id), 'agent');
      const perms = [
        'agents.export',
        'agents.files.read',
        'agents.config.read',
        'agents.rules.read',
        'agents.styles.read',
        'agents.workflows.read',
        'agents.memory.read',
      ] as const;
      for (const permissionId of perms) {
        await authorizeObject(context, permissionId, { agentId: row.id }, NOT_FOUND_MESSAGES.agent);
      }
      if (row.hooksEnabled || (await repo.hooks.listHookFiles(context.db, row.id)).length > 0) {
        await authorizeObject(
          context,
          'agents.hooks.read',
          { agentId: row.id },
          NOT_FOUND_MESSAGES.agent,
        );
      }
      const pkg = await buildAgentPackage(
        context.db,
        context.config.APP_SECRET_KEY,
        context.config.SELF_URL,
        row,
        { authorizeResource: (resource) => authorizePackageResource(context, resource) },
      );
      const response = zipDownloadResponse(
        new Uint8Array(await packAgentPackage(pkg)),
        `${pkg.slug}.zip`,
      );
      response.headers.set('x-package-warnings', encodeURIComponent(JSON.stringify(pkg.warnings)));
      return response;
    },
  );
  app.get(
    '/api/agents/:id/subagents/:childId/file',
    access({ kind: 'permission', permissionId: 'agents.files.read' }),
    async (c) => {
      const context = requestContext(c);
      const params = subAgentFileParams.parse(c.req.param());
      const [parent, child] = await Promise.all([
        repo.agents.getAgent(context.db, params.id),
        repo.agents.getAgent(context.db, params.childId),
      ]);
      if (!parent || !child || child.parentId !== parent.id || child.id === parent.id) {
        notFound('agent');
      }
      await authorizeAgent(context, parent, ['agents.files.read', 'agents.config.read']);
      const files = await renderAgentWorkspace(context, parent.id);
      const rendered = loadOrNotFound(
        files?.subAgents.find((subAgent) => subAgent.slug === child.slug),
        'agent',
      );
      return attachmentResponse(
        rendered.content,
        `${child.slug}.md`,
        'text/markdown; charset=utf-8',
      );
    },
  );
  app.get(
    '/api/agents/:id/memory/download',
    access({ kind: 'permission', permissionId: 'agents.memory.read' }),
    async (c) => {
      const context = requestContext(c);
      const { id } = idParams.parse(c.req.param());
      const row = await authorizedAgent(context, id, 'agents.memory.read');
      const archive = await withMemoryTargetLock(
        context.client,
        { kind: 'agent_memory', agentId: row.id, name: INDEX_FILE_NAME },
        requireUser(context).businessId,
        async () => {
          const listed = await listMemoryFiles(context.config.WORKSPACES_DIR, row.slug);
          if (listed.files.length === 0) fail('NOT_FOUND', '该专家还没有可下载的记忆文件');
          const files: Record<string, string> = {};
          for (const file of listed.files) {
            const content = await readMemoryFile(
              context.config.WORKSPACES_DIR,
              row.slug,
              file.name,
            );
            if (!content) fail('NOT_FOUND', '记忆文件在下载过程中被删除');
            files[file.name] = content.content;
          }
          return encodeZipArchive(files, {
            maxEntries: AGENT_PACKAGE_MAX_ENTRIES,
            maxUncompressedBytes: AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES,
            maxArchiveBytes: AGENT_PACKAGE_MAX_BYTES,
          });
        },
      );
      return zipDownloadResponse(new Uint8Array(archive), `${row.slug}-memory.zip`);
    },
  );
}
