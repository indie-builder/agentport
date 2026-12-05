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
import { encodePackage, readZipUpload } from '../../lib/package-zip.js';
import { withMemoryTargetLock } from '../memory/changes.js';
import { listMemoryFiles, readMemoryFile } from '../memory/memory-files.js';
import { authorizeAgent, authorizedAgent } from './access.js';
import {
  buildAgentPackage,
  importAgentPackage,
  type PackageResourceAuthorization,
  packAgentPackage,
  parseAgentPackage,
} from './package.js';
import { auditAgent } from './use-cases.js';
import { renderAgentWorkspace } from './workspace.js';

const subAgentFileParams = z.object({ id: z.string().min(1), childId: z.string().min(1) });
const PKG_PERMS = {
  server: 'servers.read',
  skill: 'skills.read',
  plugin: 'plugins.read',
  runtime_environment: 'runtime_environments.read',
} as const;
const EXPORT_PERMS = [
  'agents.export',
  'agents.files.read',
  'agents.config.read',
  'agents.rules.read',
  'agents.styles.read',
  'agents.workflows.read',
  'agents.memory.read',
] as const;

const authPkgResource = (context: RequestContext, resource: PackageResourceAuthorization) =>
  authorizeResourceAccess(
    context,
    PKG_PERMS[resource.kind],
    { ...resource, level: 'read' },
    '专家包引用的资源不存在或无权访问',
  );

export function registerAgentsHttp(app: Hono<HttpEnv>): void {
  app.post(
    '/api/import/agents',
    access({ kind: 'permission', permissionId: 'agents.import' }),
    requestBodyLimit(AGENT_PACKAGE_MAX_BYTES),
    async (c) => {
      const context = requestContext(c);
      const entries = await readZipUpload(c.req.raw, '专家包无法解析');
      const query = agentImportQuerySchema.parse(c.req.query());
      const parsed = parseAgentPackage(new Map([...entries].map(([p, e]) => [p, e.content])), {
        ...(query.slug === undefined ? {} : { slug: query.slug }),
        ...(query.name === undefined ? {} : { name: query.name }),
        executables: new Map([...entries].map(([p, e]) => [p, e.executable])),
      });
      const { businessId } = requireUser(context);
      await authorize(context, 'agents.create', { createdBy: businessId });
      const serverNames = [...new Set(parsed.servers.map((e) => e.name))];
      if (serverNames.length > 0) {
        const existing = await context.db
          .select({ name: schema.servers.name })
          .from(schema.servers)
          .where(inArray(schema.servers.name, serverNames));
        if (existing.length < serverNames.length) await authorize(context, 'servers.create');
      }
      const skillSlugs = [...new Set(parsed.skills.map((e) => e.slug))];
      if (skillSlugs.length > 0) {
        const existing = await context.db
          .select({ slug: schema.skills.slug })
          .from(schema.skills)
          .where(inArray(schema.skills.slug, skillSlugs));
        if (existing.length < skillSlugs.length) await authorize(context, 'skills.create');
      }
      if (query.runtimeEnvironmentId !== undefined)
        await authorize(context, 'runtime_environments.read');
      const { counts, ...response } = await importAgentPackage(
        context.db,
        parsed,
        {
          nodeEnv: context.config.NODE_ENV,
          selfUrl: context.config.SELF_URL,
          businessId,
          privateHostAllowlist: context.config.GENERATED_PRIVATE_HOST_ALLOWLIST,
          ...(query.runtimeEnvironmentId === undefined
            ? {}
            : { runtimeEnvironmentId: query.runtimeEnvironmentId }),
        },
        { authorizeResource: (r) => authPkgResource(context, r) },
      );
      await auditAgent(context, 'imported', response.agent.id, {
        slug: response.agent.slug,
        servers: { created: response.createdServers.length, reused: response.reusedServers.length },
        skills: response.createdSkills.length,
        files: counts.files,
        workflows: counts.workflows,
        rules: counts.rules,
        outputStyles: counts.outputStyles,
        hookFiles: counts.hookFiles,
        subAgents: response.createdSubAgents.length,
      });
      return c.json(response, 201);
    },
  );

  app.get(
    '/api/export/agents/:id',
    access({ kind: 'permission', permissionId: 'agents.export' }),
    async (c) => {
      const context = requestContext(c);
      const row = await repo.agents.getAgent(context.db, idParams.parse(c.req.param()).id);
      if (!row) notFound('agent');
      const perms =
        row.hooksEnabled || (await repo.agents.listHookFiles(context.db, row.id)).length > 0
          ? [...EXPORT_PERMS, 'agents.hooks.read' as const]
          : EXPORT_PERMS;
      for (const perm of perms)
        await authorizeObject(context, perm, { agentId: row.id }, NOT_FOUND_MESSAGES.agent);
      const pkg = await buildAgentPackage(
        context.db,
        context.config.APP_SECRET_KEY,
        context.config.SELF_URL,
        row,
        { authorizeResource: (r) => authPkgResource(context, r) },
      );
      const res = attachmentResponse(
        new Uint8Array(await packAgentPackage(pkg)),
        `${pkg.slug}.zip`,
        'application/zip',
      );
      res.headers.set('x-package-warnings', encodeURIComponent(JSON.stringify(pkg.warnings)));
      return res;
    },
  );

  app.get(
    '/api/agents/:id/subagents/:childId/file',
    access({ kind: 'permission', permissionId: 'agents.files.read' }),
    async (c) => {
      const context = requestContext(c);
      const { id, childId } = subAgentFileParams.parse(c.req.param());
      const [parent, child] = await Promise.all([
        repo.agents.getAgent(context.db, id),
        repo.agents.getAgent(context.db, childId),
      ]);
      if (!parent || !child || child.parentId !== parent.id || child.id === parent.id)
        notFound('agent');
      await authorizeAgent(context, parent, ['agents.files.read', 'agents.config.read']);
      const rendered = (await renderAgentWorkspace(context, parent.id))?.subAgents.find(
        (s) => s.slug === child.slug,
      );
      if (!rendered) notFound('agent');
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
      const row = await authorizedAgent(
        context,
        idParams.parse(c.req.param()).id,
        'agents.memory.read',
      );
      const archive = await withMemoryTargetLock(
        context.client,
        { kind: 'agent_memory', agentId: row.id, name: INDEX_FILE_NAME },
        requireUser(context).businessId,
        async () => {
          const { files: listed } = await listMemoryFiles(context.config.WORKSPACES_DIR, row.slug);
          if (listed.length === 0) fail('NOT_FOUND', '该专家还没有可下载的记忆文件');
          if (listed.length > AGENT_PACKAGE_MAX_ENTRIES)
            fail('CONFLICT', `记忆文件数超过 ${AGENT_PACKAGE_MAX_ENTRIES} 个，无法打包下载`);
          const files: Record<string, string> = {};
          let total = 0;
          for (const f of listed) {
            const content = await readMemoryFile(context.config.WORKSPACES_DIR, row.slug, f.name);
            if (!content) fail('NOT_FOUND', '记忆文件在下载过程中被删除');
            total += Buffer.byteLength(content.content, 'utf8');
            if (total > AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES)
              fail(
                'CONFLICT',
                `记忆目录解压后超过 ${AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES} 字节，无法打包下载`,
              );
            files[f.name] = content.content;
          }
          const body = encodePackage(files);
          if (body.byteLength > AGENT_PACKAGE_MAX_BYTES)
            fail('CONFLICT', `记忆目录压缩后超过 ${AGENT_PACKAGE_MAX_BYTES} 字节，无法打包下载`);
          return body;
        },
      );
      return attachmentResponse(
        new Uint8Array(archive),
        `${row.slug}-memory.zip`,
        'application/zip',
      );
    },
  );
}
