import { renderSkillMd } from '@agentport/core';
import { repo } from '@agentport/db';
import { idParams } from '@agentport/shared';
import type { Hono } from 'hono';
import { attachmentResponse } from '../../http/attachment.js';
import type { HttpEnv } from '../../http/context.js';
import { requestContext } from '../../http/context.js';
import { access } from '../../http/middleware.js';
import { loadAuthorizedResource } from '../../http/route-helpers.js';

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
