import { renderSkillMd } from '@agentport/core';
import { repo } from '@agentport/db';
import { idParams, type Skill } from '@agentport/shared';
import type { Hono } from 'hono';
import { attachmentResponse } from '../../http/attachment.js';
import type { HttpEnv } from '../../http/context.js';
import { requestContext } from '../../http/context.js';
import { access } from '../../http/middleware.js';
import { loadAuthorizedResource } from '../../http/route-helpers.js';
import { toIso } from '../../lib/iso.js';

type SkillRow = NonNullable<Awaited<ReturnType<typeof repo.skills.getSkill>>>;

export function toSkillApi(row: SkillRow): Skill {
  return {
    ...repo.skills.toSkillDefinition(row),
    id: row.id,
    sourceId: row.sourceId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    status: row.status,
    submittedAt: toIso(row.submittedAt),
    reviewedAt: toIso(row.reviewedAt),
    reviewedBy: row.reviewedBy,
    reviewNote: row.reviewNote,
  };
}

export function registerSkillsHttp(app: Hono<HttpEnv>): void {
  app.get(
    '/api/skills/:id/file',
    access({ kind: 'permission', permissionId: 'skills.read' }),
    async (c) => {
      const context = requestContext(c);
      const { id } = idParams.parse(c.req.param());
      const row = await loadAuthorizedResource({
        context,
        load: async () => {
          const found = await repo.skills.getSkill(context.db, id);
          return found?.status === 'published' ? found : null;
        },
        permissionId: 'skills.read',
        kind: 'skill',
        level: 'read',
        resource: 'skill',
      });
      return attachmentResponse(
        renderSkillMd(repo.skills.toSkillDefinition(row)),
        'SKILL.md',
        'text/markdown; charset=utf-8',
      );
    },
  );
}
