import { skillsContract } from '@agentport/contract/skills';
import { fail, NOT_FOUND_MESSAGES, parseSkillMd } from '@agentport/core';
import { repo as skillRepo } from '@agentport/db';
import type { PermissionId, ResourceAccessLevel, SkillWithAgentCount } from '@agentport/shared';
import { implement } from '@orpc/server';
import { requireUser, resourceAccessFilter } from '../../http/access.js';
import { actorOf, type RequestContext } from '../../http/context.js';
import { rethrowConflict } from '../../http/errors.js';
import {
  loadAuthorizedResource,
  loadOrNotFound,
  mapCursorPage,
  serializeDates,
} from '../../http/route-helpers.js';
import { toApi } from './api.js';

const repo = skillRepo.skills;
const filesRepo = skillRepo.skillFiles;
const skillSlugConflictMessage = '该 slug 已被其他技能占用，请换一个';
type SkillWrite = Parameters<typeof repo.createSkill>[1];
type SkillFileRow = Awaited<ReturnType<typeof filesRepo.listSkillFiles>>[number];

function requireSkill(
  context: RequestContext,
  id: string,
  permissionId: PermissionId,
  level: ResourceAccessLevel,
) {
  return loadAuthorizedResource({
    context,
    load: () => repo.getSkill(context.db, id),
    permissionId,
    kind: 'skill',
    level,
    resource: 'skill',
  });
}

function auditSkill(context: RequestContext, action: string, target: string, input?: unknown) {
  return skillRepo.audit.writeAudit(context.db, context.log, {
    actor: actorOf(context),
    action,
    target,
    ...(input === undefined ? {} : { input }),
    status: 'ok',
    requestId: context.requestId,
  });
}

function toSkillFile(row: SkillFileRow) {
  const { skillId: _, ...rest } = serializeDates(row);
  return rest;
}

async function transitionSkill(
  context: RequestContext,
  id: string,
  permissionId: PermissionId,
  action: string,
  run: () => Promise<NonNullable<Awaited<ReturnType<typeof repo.getSkill>>> | null>,
  conflictMessage: string,
  input?: unknown,
) {
  await requireSkill(context, id, permissionId, 'manage');
  const row = await run();
  if (!row) {
    return (await repo.getSkill(context.db, id))
      ? fail('CONFLICT', conflictMessage)
      : fail('NOT_FOUND', NOT_FOUND_MESSAGES.skill);
  }
  await auditSkill(context, action, row.id, input);
  return toApi(row);
}

const os = implement(skillsContract).$context<RequestContext>();
export const skillsRouter = os.router({
  list: os.list.handler(async ({ context, input: routeInput }) => {
    const access = await resourceAccessFilter(context, 'skills.read', 'skill', 'read');
    const { cursor, limit, status } = routeInput.query;
    return mapCursorPage(
      await repo.listSkills(context.db, { access, status, limit, cursor }),
      (row): SkillWithAgentCount => ({ ...toApi(row), agentCount: row.agentCount }),
    );
  }),
  create: os.create.handler(async ({ context, input: routeInput }) => {
    try {
      const row = await repo.createSkill(context.db, {
        ...routeInput.body,
        ownerBusinessId: requireUser(context).businessId,
      });
      await auditSkill(context, 'skill.created', row.id, routeInput.body);
      return toApi(row);
    } catch (err) {
      rethrowConflict(err, skillSlugConflictMessage);
    }
  }),
  importFile: os.importFile.handler(async ({ context, input: routeInput }) => {
    const { skill, warnings } = parseSkillMd(routeInput.body.skillMd);
    try {
      const row = await repo.createSkill(context.db, {
        ...skill,
        ownerBusinessId: requireUser(context).businessId,
      });
      await auditSkill(context, 'skill.imported', row.id, { slug: row.slug });
      return { skill: toApi(row), warnings };
    } catch (err) {
      rethrowConflict(err, skillSlugConflictMessage);
    }
  }),
  get: os.get.handler(async ({ context, input: routeInput }) =>
    toApi(await requireSkill(context, routeInput.params.id, 'skills.read', 'read')),
  ),
  update: os.update.handler(async ({ context, input: routeInput }) => {
    await requireSkill(context, routeInput.params.id, 'skills.update', 'manage');
    const input = routeInput.body;
    const patch: Partial<SkillWrite> = {
      ...(input.name === undefined ? {} : { name: input.name }),
      ...(input.description === undefined ? {} : { description: input.description }),
      ...(input.body === undefined ? {} : { body: input.body }),
      ...(input.license === undefined ? {} : { license: input.license }),
      ...(input.compatibility === undefined ? {} : { compatibility: input.compatibility }),
      ...(input.metadata === undefined ? {} : { metadata: input.metadata ?? {} }),
    };
    try {
      const row = loadOrNotFound(
        await repo.updateSkill(
          context.db,
          routeInput.params.id,
          patch,
          input.expectedUpdatedAt === undefined ? undefined : new Date(input.expectedUpdatedAt),
        ),
        'skill',
      );
      await auditSkill(context, 'skill.updated', row.id, patch);
      return toApi(row);
    } catch (err) {
      rethrowConflict(err, skillSlugConflictMessage);
    }
  }),
  delete: os.delete.handler(async ({ context, input: routeInput }) => {
    await requireSkill(context, routeInput.params.id, 'skills.delete', 'manage');
    if (!(await repo.deleteSkill(context.db, routeInput.params.id))) {
      return fail('NOT_FOUND', NOT_FOUND_MESSAGES.skill);
    }
    await auditSkill(context, 'skill.deleted', routeInput.params.id);
    return undefined;
  }),
  submit: os.submit.handler(({ context, input: routeInput }) =>
    transitionSkill(
      context,
      routeInput.params.id,
      'skills.update',
      'skill.submitted',
      () => repo.submitSkillForReview(context.db, routeInput.params.id),
      '只有草稿或已驳回的技能可以提交审核',
    ),
  ),
  approve: os.approve.handler(({ context, input: routeInput }) =>
    transitionSkill(
      context,
      routeInput.params.id,
      'skills.review',
      'skill.approved',
      () => repo.approveSkill(context.db, routeInput.params.id, requireUser(context).businessId),
      '只有待审核的技能可以批准',
    ),
  ),
  reject: os.reject.handler(({ context, input: routeInput }) =>
    transitionSkill(
      context,
      routeInput.params.id,
      'skills.review',
      'skill.rejected',
      () =>
        repo.rejectSkill(
          context.db,
          routeInput.params.id,
          requireUser(context).businessId,
          routeInput.body.note,
        ),
      '只有待审核的技能可以驳回',
      { note: routeInput.body.note },
    ),
  ),
  files: os.files.handler(async ({ context, input: routeInput }) => {
    const skill = await requireSkill(context, routeInput.params.id, 'skills.files.read', 'read');
    return (await filesRepo.listSkillFiles(context.db, skill.id)).map(toSkillFile);
  }),
  writeFile: os.writeFile.handler(async ({ context, input: routeInput }) => {
    const skill = await requireSkill(context, routeInput.params.id, 'skills.files.write', 'manage');
    const path = routeInput.params.path;
    const row = await filesRepo.upsertSkillFile(
      context.db,
      skill.id,
      path,
      routeInput.body.content,
    );
    await auditSkill(context, 'skill.file.written', skill.id, { path });
    return toSkillFile(row);
  }),
  deleteFile: os.deleteFile.handler(async ({ context, input: routeInput }) => {
    const skill = await requireSkill(context, routeInput.params.id, 'skills.files.write', 'manage');
    if (!(await filesRepo.deleteSkillFile(context.db, skill.id, routeInput.params.path))) {
      return fail('NOT_FOUND', NOT_FOUND_MESSAGES.skill);
    }
    await auditSkill(context, 'skill.file.deleted', skill.id, { path: routeInput.params.path });
    return undefined;
  }),
});
