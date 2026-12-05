import { NOT_FOUND_MESSAGES, renderSkillMd } from '@agentport/core';
import { repo } from '@agentport/db';
import { idParams } from '@agentport/shared';
import type { Hono } from 'hono';
import { requireResource } from '../../http/access.js';
import { attachmentResponse } from '../../http/attachment.js';
import { type HttpEnv, requestContext } from '../../http/context.js';
import { access } from '../../http/middleware.js';

export function registerSkillsHttp(app: Hono<HttpEnv>): void {
  app.get(
    '/api/skills/:id/file',
    access({ kind: 'permission', permissionId: 'skills.read' }),
    async (c) => {
      const ctx = requestContext(c);
      const row = await repo.servers.getSkill(ctx.db, idParams.parse(c.req.param()).id);
      const skill = await requireResource(
        ctx,
        row?.status === 'published' ? row : null,
        'skills.read',
        'skill',
        'read',
        NOT_FOUND_MESSAGES.skill,
      );
      return attachmentResponse(
        renderSkillMd(repo.servers.toSkillDefinition(skill)),
        'SKILL.md',
        'text/markdown; charset=utf-8',
      );
    },
  );
}
