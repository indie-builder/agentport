import { skillsContract } from '@agentport/contract/skills';
import { fail, NOT_FOUND_MESSAGES, parseSkillMd } from '@agentport/core';
import { repo, type Transaction } from '@agentport/db';
import type { PermissionId, ResourceAccessLevel } from '@agentport/shared';

import { requireResource, requireUser, resourceAccessFilter } from '../../http/access.js';
import { auditedMutation } from '../../http/audit.js';
import type { RequestContext } from '../../http/context.js';
import { routerFor } from '../../http/orpc.js';
import { cursorOption, mapPage } from '../../http/pagination.js';
import { toApi } from './api.js';

const os = routerFor(skillsContract);
const db = repo.servers;
const MISSING = NOT_FOUND_MESSAGES.skill;
const CONFLICT = { unique: '该 slug 已被其他技能占用，请换一个' };
type SkillWrite = Parameters<typeof db.createSkill>[1];

const need = async (c: RequestContext, id: string, p: PermissionId, l: ResourceAccessLevel) =>
  requireResource(c, await db.getSkill(c.db, id), p, 'skill', l, MISSING);

async function reviewOp(
  c: RequestContext,
  id: string,
  perm: PermissionId,
  op: (tx: Transaction) => ReturnType<typeof db.submitSkillForReview>,
  conflict: string,
  act: string,
  extra?: unknown,
) {
  await need(c, id, perm, 'manage');
  const row = await auditedMutation(
    c,
    { domain: 'skill', action: act, target: (r: { id: string }) => r.id, ...(extra !== undefined && { input: extra }) },
    async (tx) => {
      const row = await op(tx);
      if (!row) {
        const exists = await db.getSkill(tx, id);
        fail(exists ? 'CONFLICT' : 'NOT_FOUND', exists ? conflict : MISSING);
      }
      return row;
    },
  );
  return toApi(row);
}

export const skillsRouter = os.router({
  list: os.list.handler(async ({ context: c, input: { query: q } }) => {
    const access = await resourceAccessFilter(c, 'skills.read', 'skill', 'read');
    return mapPage(
      await db.listSkills(c.db, { access, status: q.status, limit: q.limit, ...cursorOption(q.cursor) }),
      (r) => ({
        ...toApi(r),
        agentCount: r.agentCount,
      }),
    );
  }),
  create: os.create.handler(async ({ context: c, input: { body } }) =>
    toApi(
      await auditedMutation(
        c,
        { domain: 'skill', action: 'created', target: (r) => r.id, input: body, conflict: CONFLICT },
        (tx) => db.createSkill(tx, { ...body, ownerBusinessId: requireUser(c).businessId }),
      ),
    ),
  ),
  importFile: os.importFile.handler(async ({ context: c, input: { body } }) => {
    const { skill, warnings } = parseSkillMd(body.skillMd);
    const row = await auditedMutation(
      c,
      {
        domain: 'skill',
        action: 'imported',
        target: (r: { id: string }) => r.id,
        input: { slug: skill.slug },
        conflict: CONFLICT,
      },
      (tx) => db.createSkill(tx, { ...skill, ownerBusinessId: requireUser(c).businessId }),
    );
    return { skill: toApi(row), warnings };
  }),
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
    return toApi(
      await auditedMutation(
        c,
        { domain: 'skill', action: 'updated', target: (r) => r.id, input: patch, conflict: CONFLICT },
        async (tx) =>
          (await db.updateSkill(
            tx,
            params.id,
            patch,
            b.expectedUpdatedAt ? new Date(b.expectedUpdatedAt) : undefined,
          )) ?? fail('NOT_FOUND', MISSING),
      ),
    );
  }),
  delete: os.delete.handler(async ({ context: c, input: { params } }) => {
    await need(c, params.id, 'skills.delete', 'manage');
    await auditedMutation(c, { domain: 'skill', action: 'deleted', target: params.id }, async (tx) => {
      if (!(await db.deleteSkill(tx, params.id))) fail('NOT_FOUND', MISSING);
    });
  }),
  submit: os.submit.handler(({ context: c, input: i }) =>
    reviewOp(
      c,
      i.params.id,
      'skills.update',
      (tx) => db.submitSkillForReview(tx, i.params.id),
      '只有草稿或已驳回的技能可以提交审核',
      'submitted',
    ),
  ),
  approve: os.approve.handler(({ context: c, input: i }) =>
    reviewOp(
      c,
      i.params.id,
      'skills.review',
      (tx) => db.approveSkill(tx, i.params.id, requireUser(c).businessId),
      '只有待审核的技能可以批准',
      'approved',
    ),
  ),
  reject: os.reject.handler(({ context: c, input: i }) =>
    reviewOp(
      c,
      i.params.id,
      'skills.review',
      (tx) => db.rejectSkill(tx, i.params.id, requireUser(c).businessId, i.body.note),
      '只有待审核的技能可以驳回',
      'rejected',
      { note: i.body.note },
    ),
  ),
  files: os.files.handler(async ({ context: c, input: { params } }) =>
    db.listSkillFiles(c.db, (await need(c, params.id, 'skills.files.read', 'read')).id),
  ),
  writeFile: os.writeFile.handler(async ({ context: c, input: { params, body } }) => {
    const s = await need(c, params.id, 'skills.files.write', 'manage');
    return auditedMutation(
      c,
      { domain: 'skill', action: 'file.written', target: s.id, input: { path: params.path } },
      (tx) => db.upsertSkillFile(tx, s.id, params.path, body.content),
    );
  }),
  deleteFile: os.deleteFile.handler(async ({ context: c, input: { params } }) => {
    const s = await need(c, params.id, 'skills.files.write', 'manage');
    await auditedMutation(
      c,
      { domain: 'skill', action: 'file.deleted', target: s.id, input: { path: params.path } },
      async (tx) => {
        if (!(await db.deleteSkillFile(tx, s.id, params.path))) fail('NOT_FOUND', MISSING);
      },
    );
  }),
});
