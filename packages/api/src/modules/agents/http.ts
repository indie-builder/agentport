import * as core from '@agentport/core';
import { repo, schema } from '@agentport/db';
import * as sp from '@agentport/shared';
import { inArray } from 'drizzle-orm';
import type { Hono } from 'hono';
import { z } from 'zod';
import * as acc from '../../http/access.js';
import { attachmentResponse } from '../../http/attachment.js';
import { requestBodyLimit } from '../../http/body-limit.js';
import { type HttpEnv, type RequestContext, requestContext } from '../../http/context.js';
import { access } from '../../http/middleware.js';
import { agentImportQuerySchema } from '../../http/native-schemas.js';
import { loadOrNotFound, readZipUpload, zipDownloadResponse } from '../../http/route-helpers.js';
import { encodeZipArchive, readZipArchive } from '../../lib/package-zip.js';
import { withMemoryTargetLock } from '../memory/changes.js';
import { listMemoryFiles, readMemoryFile } from '../memory/memory-files.js';
import {
  buildAgentPackage,
  type PackageResourceAuthorization,
  packAgentPackage,
} from './package.js';
import { importAgentPackage, parseAgentPackage } from './package-import.js';
import { authorizeAgent, authorizedAgent, renderAgentWorkspace } from './shared.js';

const subAgentFileParams = z.object({ id: z.string().min(1), childId: z.string().min(1) });
const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
const PKG_LIMITS = {
  maxEntries: sp.AGENT_PACKAGE_MAX_ENTRIES,
  maxUncompressedBytes: sp.AGENT_PACKAGE_MAX_UNCOMPRESSED_BYTES,
  maxArchiveBytes: sp.AGENT_PACKAGE_MAX_BYTES,
};
const resourcePerms = {
  server: 'servers.read',
  skill: 'skills.read',
  plugin: 'plugins.read',
  runtime_environment: 'runtime_environments.read',
} as const;
const authPkg = (ctx: RequestContext, res: PackageResourceAuthorization) =>
  acc.authorizeResourceAccess(
    ctx,
    resourcePerms[res.kind],
    { ...res, level: 'read' },
    '专家包引用的资源不存在或无权访问',
  );

export function registerAgentsHttp(app: Hono<HttpEnv>): void {
  const perm = (permissionId: sp.PermissionId) => access({ kind: 'permission', permissionId });

  app.post(
    '/api/import/agents',
    perm('agents.import'),
    requestBodyLimit(sp.AGENT_PACKAGE_MAX_BYTES),
    async (c) => {
      const ctx = requestContext(c);
      const archive = await readZipArchive(
        await readZipUpload(c.req.raw, sp.AGENT_PACKAGE_MAX_BYTES),
        PKG_LIMITS,
      );
      const files = new Map<string, string>();
      const executables = new Map<string, boolean>();
      for (const [path, entry] of archive) {
        try {
          files.set(path, strictUtf8.decode(entry.data));
        } catch {
          core.fail('INVALID_INPUT', `「${path}」不是 UTF-8 文本；专家包只支持文本资源`, { path });
        }
        executables.set(path, entry.executable);
      }
      const query = agentImportQuerySchema.parse(c.req.query());
      const parsed = parseAgentPackage(files, {
        ...(query.slug === undefined ? {} : { slug: query.slug }),
        ...(query.name === undefined ? {} : { name: query.name }),
        executables,
      });
      const principal = acc.requireUser(ctx);
      await acc.authorize(ctx, 'agents.create', { createdBy: principal.businessId });
      const serverNames = [...new Set(parsed.servers.map((e) => e.name))];
      if (serverNames.length) {
        const existing = await ctx.db
          .select({ name: schema.servers.name })
          .from(schema.servers)
          .where(inArray(schema.servers.name, serverNames));
        if (existing.length < serverNames.length) await acc.authorize(ctx, 'servers.create');
      }
      const skillSlugs = [...new Set(parsed.skills.map((e) => e.slug))];
      if (skillSlugs.length) {
        const existing = await ctx.db
          .select({ slug: schema.skills.slug })
          .from(schema.skills)
          .where(inArray(schema.skills.slug, skillSlugs));
        if (existing.length < skillSlugs.length) await acc.authorize(ctx, 'skills.create');
      }
      if (query.runtimeEnvironmentId !== undefined)
        await acc.authorize(ctx, 'runtime_environments.read');
      const importOpts = {
        nodeEnv: ctx.config.NODE_ENV,
        selfUrl: ctx.config.SELF_URL,
        businessId: principal.businessId,
        privateHostAllowlist: ctx.config.GENERATED_PRIVATE_HOST_ALLOWLIST,
        ...(query.runtimeEnvironmentId === undefined
          ? {}
          : { runtimeEnvironmentId: query.runtimeEnvironmentId }),
      };
      const { counts, ...response } = await importAgentPackage(ctx.db, parsed, importOpts, {
        authorizeResource: (r) => authPkg(ctx, r),
      });
      await repo.audit.writeAudit(ctx.db, ctx.log, {
        actor: principal.businessId,
        action: 'agent.imported',
        target: response.agent.id,
        input: {
          slug: response.agent.slug,
          servers: {
            created: response.createdServers.length,
            reused: response.reusedServers.length,
          },
          skills: response.createdSkills.length,
          ...counts,
        },
        status: 'ok',
        requestId: ctx.requestId,
      });
      return c.json(response, 201);
    },
  );

  app.get('/api/export/agents/:id', perm('agents.export'), async (c) => {
    const ctx = requestContext(c);
    const { id } = sp.idParams.parse(c.req.param());
    const row = loadOrNotFound(await repo.agents.getAgent(ctx.db, id), 'agent');
    const perms = [
      'agents.export',
      'agents.files.read',
      'agents.config.read',
      'agents.rules.read',
      'agents.styles.read',
      'agents.workflows.read',
      'agents.memory.read',
    ] as const;
    for (const p of perms)
      await acc.authorizeObject(ctx, p, { agentId: row.id }, core.NOT_FOUND_MESSAGES.agent);
    if (row.hooksEnabled || (await repo.hooks.listHookFiles(ctx.db, row.id)).length > 0)
      await acc.authorizeObject(
        ctx,
        'agents.hooks.read',
        { agentId: row.id },
        core.NOT_FOUND_MESSAGES.agent,
      );
    const pkg = await buildAgentPackage(
      ctx.db,
      ctx.config.APP_SECRET_KEY,
      ctx.config.SELF_URL,
      row,
      {
        authorizeResource: (r) => authPkg(ctx, r),
      },
    );
    const res = zipDownloadResponse(new Uint8Array(await packAgentPackage(pkg)), `${pkg.slug}.zip`);
    res.headers.set('x-package-warnings', encodeURIComponent(JSON.stringify(pkg.warnings)));
    return res;
  });

  app.get('/api/agents/:id/subagents/:childId/file', perm('agents.files.read'), async (c) => {
    const ctx = requestContext(c);
    const params = subAgentFileParams.parse(c.req.param());
    const [parent, child] = await Promise.all([
      repo.agents.getAgent(ctx.db, params.id),
      repo.agents.getAgent(ctx.db, params.childId),
    ]);
    if (!parent || !child || child.parentId !== parent.id || child.id === parent.id)
      core.notFound('agent');
    await authorizeAgent(ctx, parent, ['agents.files.read', 'agents.config.read']);
    const rendered = loadOrNotFound(
      (await renderAgentWorkspace(ctx, parent.id))?.subAgents.find((s) => s.slug === child.slug),
      'agent',
    );
    return attachmentResponse(rendered.content, `${child.slug}.md`, 'text/markdown; charset=utf-8');
  });

  app.get('/api/agents/:id/memory/download', perm('agents.memory.read'), async (c) => {
    const ctx = requestContext(c);
    const row = await authorizedAgent(
      ctx,
      sp.idParams.parse(c.req.param()).id,
      'agents.memory.read',
    );
    const target = { kind: 'agent_memory', agentId: row.id, name: sp.INDEX_FILE_NAME } as const;
    const archive = await withMemoryTargetLock(
      ctx.client,
      target,
      acc.requireUser(ctx).businessId,
      async () => {
        const listed = await listMemoryFiles(ctx.config.WORKSPACES_DIR, row.slug);
        if (!listed.files.length) core.fail('NOT_FOUND', '该专家还没有可下载的记忆文件');
        const files: Record<string, string> = {};
        for (const file of listed.files) {
          const content = await readMemoryFile(ctx.config.WORKSPACES_DIR, row.slug, file.name);
          if (!content) core.fail('NOT_FOUND', '记忆文件在下载过程中被删除');
          files[file.name] = content.content;
        }
        return encodeZipArchive(files, PKG_LIMITS);
      },
    );
    return zipDownloadResponse(new Uint8Array(archive), `${row.slug}-memory.zip`);
  });
}
