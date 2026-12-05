import { skillsContract } from '@agentport/contract/skills';
import { fail, NOT_FOUND_MESSAGES, parseSkillMd } from '@agentport/core';
import { repo } from '@agentport/db';
import type { PermissionId, ResourceAccessLevel, SkillWithAgentCount } from '@agentport/shared';

import { requireResource, requireUser, resourceAccessFilter } from '../../http/access.js';
import { domainAudit } from '../../http/audit.js';
import type { RequestContext } from '../../http/context.js';
import { rethrowConflict } from '../../http/errors.js';
import { routerFor } from '../../http/orpc.js';
import { cursorOption, mapPage } from '../../http/pagination.js';
import { omitIso } from '../../lib/iso.js';
import { toApi } from './api.js';

const os = routerFor(skillsContract);
const db = repo.servers;
const audit = domainAudit('skill');
const MISSING = NOT_FOUND_MESSAGES.skill;
const SLUG_CONFLICT = '该 slug 已被其他技能占用，请换一个';
type SkillWrite = Parameters<typeof db.createSkill>[1];

const need = async (c: RequestContext, id: string, p: PermissionId, l: ResourceAccessLevel) =>
  requireResource(c, await db.getSkill(c.db, id), p, 'skill', l, MISSING);

const withConflict = async <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (e) {
    rethrowConflict(e, SLUG_CONFLICT);
  }
};

async function reviewOp(
  c: RequestContext,
  id: string,
  perm: PermissionId,
  op: () => ReturnType<typeof db.submitSkillForReview>,
  conflict: string,
  act: string,
  extra?: unknown,
) {
  await need(c, id, perm, 'manage');
  const row = await op();
  if (!row) {
    const exists = await db.getSkill(c.db, id);
    fail(exists ? 'CONFLICT' : 'NOT_FOUND', exists ? conflict : MISSING);
  }
  await audit(c, act, row.id, extra);
  return toApi(row);
}

export const skillsRouter = os.router({
  list: os.list.handler(async ({ context: c, input: { query: q } }) => {
    const access = await resourceAccessFilter(c, 'skills.read', 'skill', 'read');
    return mapPage(
      await db.listSkills(c.db, {
        access,
        status: q.status,
        ...cursorOption(q.cursor),
        limit: q.limit,
      }),
      (r): SkillWithAgentCount => ({ ...toApi(r), agentCount: r.agentCount }),
    );
  }),
  create: os.create.handler(({ context: c, input: { body } }) =>
    withConflict(async () => {
      const row = await db.createSkill(c.db, {
        ...body,
        ownerBusinessId: requireUser(c).businessId,
      });
      await audit(c, 'created', row.id, body);
      return toApi(row);
    }),
  ),
  importFile: os.importFile.handler(({ context: c, input: { body } }) =>
    withConflict(async () => {
      const { skill, warnings } = parseSkillMd(body.skillMd);
      const row = await db.createSkill(c.db, {
        ...skill,
        ownerBusinessId: requireUser(c).businessId,
      });
      await audit(c, 'imported', row.id, { slug: row.slug });
      return { skill: toApi(row), warnings };
    }),
  ),
  get: os.get.handler(async ({ context: c, input: { params } }) =>
    toApi(await need(c, params.id, 'skills.read', 'read')),
  ),
  update: os.update.handler(async ({ context: c, input: { params, body: b } }) => {
    await need(c, params.id, 'skills.update', 'manage');
    const patch: Partial<SkillWrite> = {
      ...(b.name !== undefined && { name: b.name }),
      ...(b.description !== undefined && { description: b.description }),
      ...(b.body !== undefined && { body: b.body }),
      ...(b.license !== undefined && { license: b.license }),
      ...(b.compatibility !== undefined && { compatibility: b.compatibility }),
      ...(b.metadata !== undefined && { metadata: b.metadata ?? {} }),
    };
    return withConflict(async () => {
      const row = await db.updateSkill(
        c.db,
        params.id,
        patch,
        b.expectedUpdatedAt ? new Date(b.expectedUpdatedAt) : undefined,
      );
      if (!row) fail('NOT_FOUND', MISSING);
      await audit(c, 'updated', row.id, patch);
      return toApi(row);
    });
  }),
  delete: os.delete.handler(async ({ context: c, input: { params } }) => {
    await need(c, params.id, 'skills.delete', 'manage');
    if (!(await db.deleteSkill(c.db, params.id))) fail('NOT_FOUND', MISSING);
    await audit(c, 'deleted', params.id);
    return undefined;
  }),
  submit: os.submit.handler(({ context: c, input: i }) =>
    reviewOp(
      c,
      i.params.id,
      'skills.update',
      () => db.submitSkillForReview(c.db, i.params.id),
      '只有草稿或已驳回的技能可以提交审核',
      'submitted',
    ),
  ),
  approve: os.approve.handler(({ context: c, input: i }) =>
    reviewOp(
      c,
      i.params.id,
      'skills.review',
      () => db.approveSkill(c.db, i.params.id, requireUser(c).businessId),
      '只有待审核的技能可以批准',
      'approved',
    ),
  ),
  reject: os.reject.handler(({ context: c, input: i }) =>
    reviewOp(
      c,
      i.params.id,
      'skills.review',
      () => db.rejectSkill(c.db, i.params.id, requireUser(c).businessId, i.body.note),
      '只有待审核的技能可以驳回',
      'rejected',
      { note: i.body.note },
    ),
  ),
  files: os.files.handler(async ({ context: c, input: { params } }) => {
    const s = await need(c, params.id, 'skills.files.read', 'read');
    return (await db.listSkillFiles(c.db, s.id)).map((r) => omitIso(r, ['skillId']));
  }),
  writeFile: os.writeFile.handler(async ({ context: c, input: { params, body } }) => {
    const s = await need(c, params.id, 'skills.files.write', 'manage');
    const r = await db.upsertSkillFile(c.db, s.id, params.path, body.content);
    await audit(c, 'file.written', s.id, { path: params.path });
    return omitIso(r, ['skillId']);
  }),
  deleteFile: os.deleteFile.handler(async ({ context: c, input: { params } }) => {
    const s = await need(c, params.id, 'skills.files.write', 'manage');
    if (!(await db.deleteSkillFile(c.db, s.id, params.path))) fail('NOT_FOUND', MISSING);
    await audit(c, 'file.deleted', s.id, { path: params.path });
    return undefined;
  }),
});
