import { skillsContract } from '@agentport/contract/skills';
import { fail, NOT_FOUND_MESSAGES, parseSkillMd } from '@agentport/core';
import { repo as skillRepo } from '@agentport/db';
import type { PermissionId, ResourceAccessLevel, SkillWithAgentCount } from '@agentport/shared';
import { implement } from '@orpc/server';
import { auditOk, requireUser, resourceAccessFilter } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { rethrowConflict } from '../../http/errors.js';
import {
  loadAuthorizedResource,
  loadOrNotFound,
  mapCursorPage,
  serializeDates,
} from '../../http/route-helpers.js';
import { toSkillApi as toApi } from './http.js';

const repo = skillRepo.skills;
const filesRepo = skillRepo.skillFiles;
const skillSlugConflictMessage = '该 slug 已被其他技能占用，请换一个';
type SkillWrite = Parameters<typeof repo.createSkill>[1];
type SkillFileRow = Awaited<ReturnType<typeof filesRepo.listSkillFiles>>[number];

const requireSkill = (
  context: RequestContext,
  id: string,
  permissionId: PermissionId,
  level: ResourceAccessLevel,
) =>
  loadAuthorizedResource({
    context,
    load: () => repo.getSkill(context.db, id),
    permissionId,
    kind: 'skill',
    level,
    resource: 'skill',
  });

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
  if (!row)
    return (await repo.getSkill(context.db, id))
      ? fail('CONFLICT', conflictMessage)
      : fail('NOT_FOUND', NOT_FOUND_MESSAGES.skill);
  await auditOk(context, action, row.id, input);
  return toApi(row);
}

const os = implement(skillsContract).$context<RequestContext>();
export const skillsRouter = os.router({
  list: os.list.handler(async ({ context, input }) => {
    const access = await resourceAccessFilter(context, 'skills.read', 'skill', 'read');
    return mapCursorPage(
      await repo.listSkills(context.db, {
        access,
        status: input.query.status,
        limit: input.query.limit,
        cursor: input.query.cursor,
      }),
      (row): SkillWithAgentCount => ({ ...toApi(row), agentCount: row.agentCount }),
    );
  }),
  create: os.create.handler(async ({ context, input }) => {
    try {
      const row = await repo.createSkill(context.db, {
        ...input.body,
        ownerBusinessId: requireUser(context).businessId,
      });
      await auditOk(context, 'skill.created', row.id, input.body);
      return toApi(row);
    } catch (err) {
      rethrowConflict(err, skillSlugConflictMessage);
    }
  }),
  importFile: os.importFile.handler(async ({ context, input }) => {
    const { skill, warnings } = parseSkillMd(input.body.skillMd);
    try {
      const row = await repo.createSkill(context.db, {
        ...skill,
        ownerBusinessId: requireUser(context).businessId,
      });
      await auditOk(context, 'skill.imported', row.id, { slug: row.slug });
      return { skill: toApi(row), warnings };
    } catch (err) {
      rethrowConflict(err, skillSlugConflictMessage);
    }
  }),
  get: os.get.handler(async ({ context, input }) =>
    toApi(await requireSkill(context, input.params.id, 'skills.read', 'read')),
  ),
  update: os.update.handler(async ({ context, input: routeInput }) => {
    await requireSkill(context, routeInput.params.id, 'skills.update', 'manage');
    const b = routeInput.body;
    const patch: Partial<SkillWrite> = {
      ...(b.name === undefined ? {} : { name: b.name }),
      ...(b.description === undefined ? {} : { description: b.description }),
      ...(b.body === undefined ? {} : { body: b.body }),
      ...(b.license === undefined ? {} : { license: b.license }),
      ...(b.compatibility === undefined ? {} : { compatibility: b.compatibility }),
      ...(b.metadata === undefined ? {} : { metadata: b.metadata ?? {} }),
    };
    try {
      const row = loadOrNotFound(
        await repo.updateSkill(
          context.db,
          routeInput.params.id,
          patch,
          b.expectedUpdatedAt === undefined ? undefined : new Date(b.expectedUpdatedAt),
        ),
        'skill',
      );
      await auditOk(context, 'skill.updated', row.id, patch);
      return toApi(row);
    } catch (err) {
      rethrowConflict(err, skillSlugConflictMessage);
    }
  }),
  delete: os.delete.handler(async ({ context, input }) => {
    await requireSkill(context, input.params.id, 'skills.delete', 'manage');
    if (!(await repo.deleteSkill(context.db, input.params.id)))
      return fail('NOT_FOUND', NOT_FOUND_MESSAGES.skill);
    await auditOk(context, 'skill.deleted', input.params.id);
    return undefined;
  }),
  submit: os.submit.handler(({ context, input }) =>
    transitionSkill(
      context,
      input.params.id,
      'skills.update',
      'skill.submitted',
      () => repo.submitSkillForReview(context.db, input.params.id),
      '只有草稿或已驳回的技能可以提交审核',
    ),
  ),
  approve: os.approve.handler(({ context, input }) =>
    transitionSkill(
      context,
      input.params.id,
      'skills.review',
      'skill.approved',
      () => repo.approveSkill(context.db, input.params.id, requireUser(context).businessId),
      '只有待审核的技能可以批准',
    ),
  ),
  reject: os.reject.handler(({ context, input }) =>
    transitionSkill(
      context,
      input.params.id,
      'skills.review',
      'skill.rejected',
      () =>
        repo.rejectSkill(
          context.db,
          input.params.id,
          requireUser(context).businessId,
          input.body.note,
        ),
      '只有待审核的技能可以驳回',
      { note: input.body.note },
    ),
  ),
  files: os.files.handler(async ({ context, input }) => {
    const skill = await requireSkill(context, input.params.id, 'skills.files.read', 'read');
    return (await filesRepo.listSkillFiles(context.db, skill.id)).map(toSkillFile);
  }),
  writeFile: os.writeFile.handler(async ({ context, input }) => {
    const skill = await requireSkill(context, input.params.id, 'skills.files.write', 'manage');
    const row = await filesRepo.upsertSkillFile(
      context.db,
      skill.id,
      input.params.path,
      input.body.content,
    );
    await auditOk(context, 'skill.file.written', skill.id, { path: input.params.path });
    return toSkillFile(row);
  }),
  deleteFile: os.deleteFile.handler(async ({ context, input }) => {
    const skill = await requireSkill(context, input.params.id, 'skills.files.write', 'manage');
    if (!(await filesRepo.deleteSkillFile(context.db, skill.id, input.params.path)))
      return fail('NOT_FOUND', NOT_FOUND_MESSAGES.skill);
    await auditOk(context, 'skill.file.deleted', skill.id, { path: input.params.path });
    return undefined;
  }),
});
