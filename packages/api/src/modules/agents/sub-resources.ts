import { agentsContract } from '@agentport/contract/agents';
import { fail, notFound } from '@agentport/core';
import { repo as allRepo, schema } from '@agentport/db';
import { AGENT_HOOK_FILE_LIMIT, type PermissionId } from '@agentport/shared';
import { implement } from '@orpc/server';
import { and, eq } from 'drizzle-orm';
import { requireUser } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { serializeDates } from '../../http/route-helpers.js';
import {
  readMemoryTarget,
  withMemoryTargetLock,
  writeMemoryTargetLocked,
} from '../memory/changes.js';
import { listMemoryFiles, readMemoryFile } from '../memory/memory-files.js';
import * as s from './shared.js';

const STYLE_MISSING = '该输出风格不存在，可能已被删除';
const os = implement(agentsContract).$context<RequestContext>();
type AgentRow = allRepo.agents.AgentRow;
type AgentTx = Parameters<Parameters<RequestContext['db']['transaction']>[0]>[0];
type LockTarget =
  | { kind: 'agent_memory'; agentId: string; name: string }
  | { kind: 'agent_rule'; agentId: string; slug: string };
type LockPatch =
  | { manualContent: string | null }
  | { after: { content: string | null; globs: string; index: null } };

async function writeLocked<T>(
  c: RequestContext,
  target: LockTarget,
  patch: LockPatch,
  readBack: () => Promise<T>,
) {
  const bid = requireUser(c).businessId;
  return withMemoryTargetLock(c.client, target, bid, async () => {
    const opts = {
      workspacesDir: c.config.WORKSPACES_DIR,
      businessId: bid,
      target,
      ...patch,
      logger: c.log,
    };
    await writeMemoryTargetLocked(c.db, opts);
    return readBack();
  });
}

async function deleteLocked(
  c: RequestContext,
  target: LockTarget,
  exists: (b: string) => Promise<boolean>,
  patch: LockPatch,
) {
  const bid = requireUser(c).businessId;
  const ok = await withMemoryTargetLock(c.client, target, bid, async () => {
    if (!(await exists(bid))) return false;
    await writeMemoryTargetLocked(c.db, {
      workspacesDir: c.config.WORKSPACES_DIR,
      businessId: bid,
      target,
      ...patch,
      logger: c.log,
    });
    return true;
  });
  if (!ok) notFound('agent');
}

const byAgent =
  <I extends { params: { id: string } }, O>(
    perm: PermissionId,
    fn: (c: RequestContext, a: AgentRow, i: I) => O,
  ) =>
  async ({ context: c, input: i }: { context: RequestContext; input: I }): Promise<Awaited<O>> =>
    await fn(c, await s.authorizedAgent(c, i.params.id, perm), i);

async function draftTx<T>(
  c: RequestContext,
  id: string,
  perm: PermissionId,
  action: string,
  fn: (tx: AgentTx, a: AgentRow) => Promise<T | null | false>,
  opts: { auditInput?: (r: T) => unknown; onMissing?: () => never } = {},
) {
  const agent = await s.authorizedAgent(c, id, perm);
  return s.withDraftVersion(c, agent.id, action, (tx) => fn(tx, agent), opts);
}

const ruleWhere = (agentId: string, slug: string) =>
  and(eq(schema.agentRules.agentId, agentId), eq(schema.agentRules.slug, slug));
const mustExist = <T>(v: T | null | undefined, msg: string): T => {
  if (!v) throw new Error(msg);
  return v;
};

const styleDraft =
  (action: string, op: (tx: AgentTx, id: string, slug: string) => Promise<boolean>) =>
  async ({
    context: c,
    input: { params },
  }: {
    context: RequestContext;
    input: { params: { id: string; slug: string } };
  }) => {
    await draftTx(
      c,
      params.id,
      'agents.styles.write',
      action,
      (tx, a) => op(tx, a.id, params.slug),
      {
        auditInput: () => ({ slug: params.slug }),
        onMissing: () => fail('NOT_FOUND', STYLE_MISSING),
      },
    );
  };

export const subResourceHandlers = {
  memory: os.memory.handler(
    byAgent('agents.memory.read', (c, a) => listMemoryFiles(c.config.WORKSPACES_DIR, a.slug)),
  ),
  memoryFile: os.memoryFile.handler(
    byAgent(
      'agents.memory.read',
      async (c, a, i) =>
        (await readMemoryFile(c.config.WORKSPACES_DIR, a.slug, i.params.name)) ?? notFound('agent'),
    ),
  ),
  writeMemory: os.writeMemory.handler(
    byAgent('agents.memory.write', async (c, row, { params, body }) => {
      const target = { kind: 'agent_memory', agentId: row.id, name: params.name } as const;
      const read = async () =>
        mustExist(
          await readMemoryFile(c.config.WORKSPACES_DIR, row.slug, params.name),
          'memory file disappeared after write',
        );
      const file = await writeLocked(c, target, { manualContent: body.content }, read);
      await s.auditAgent(c, 'agent.memory.write', row.id, { name: params.name });
      return file;
    }),
  ),
  deleteMemory: os.deleteMemory.handler(
    byAgent('agents.memory.write', async (c, row, { params }) => {
      const t = { kind: 'agent_memory', agentId: row.id, name: params.name } as const;
      const exists = async (b: string) =>
        (await readMemoryTarget(c.db, c.config.WORKSPACES_DIR, t, b)).content !== null;
      await deleteLocked(c, t, exists, { manualContent: null });
      await s.auditAgent(c, 'agent.memory.delete', row.id, { name: params.name });
    }),
  ),
  rules: os.rules.handler(
    byAgent('agents.rules.read', async (c, a) =>
      (await allRepo.rules.listRules(c.db, a.id)).map(serializeDates),
    ),
  ),
  writeRule: os.writeRule.handler(
    byAgent('agents.rules.write', async (c, agent, { params, body }) => {
      const target = { kind: 'agent_rule', agentId: agent.id, slug: params.slug } as const;
      const patch = { after: { content: body.content, globs: body.globs, index: null } };
      const read = async () => {
        const [rule] = await c.db
          .select()
          .from(schema.agentRules)
          .where(ruleWhere(agent.id, params.slug))
          .limit(1);
        return mustExist(rule, 'rule disappeared after write');
      };
      const row = await writeLocked(c, target, patch, read);
      await s.auditAgent(c, 'agent.rule.written', agent.id, { slug: row.slug });
      return serializeDates(row);
    }),
  ),
  deleteRule: os.deleteRule.handler(
    byAgent('agents.rules.write', async (c, agent, { params }) => {
      const target = { kind: 'agent_rule', agentId: agent.id, slug: params.slug } as const;
      const exists = async () =>
        (
          await c.db
            .select({ id: schema.agentRules.id })
            .from(schema.agentRules)
            .where(ruleWhere(agent.id, params.slug))
            .limit(1)
        ).length > 0;
      await deleteLocked(c, target, exists, { after: { content: null, globs: '', index: null } });
      await s.auditAgent(c, 'agent.rule.deleted', agent.id, { slug: params.slug });
    }),
  ),
  outputStyles: os.outputStyles.handler(
    byAgent('agents.styles.read', async (c, a) =>
      (await allRepo.outputStyles.listOutputStyles(c.db, a.id)).map(serializeDates),
    ),
  ),
  writeOutputStyle: os.writeOutputStyle.handler(async ({ context: c, input: { params, body } }) =>
    serializeDates(
      await draftTx(
        c,
        params.id,
        'agents.styles.write',
        'agent.output_style.written',
        (tx, a) => allRepo.outputStyles.upsertOutputStyle(tx, a.id, { slug: params.slug, ...body }),
        { auditInput: (w) => ({ slug: w.slug }) },
      ),
    ),
  ),
  unselectOutputStyle: os.unselectOutputStyle.handler(
    styleDraft('agent.output_style.unselected', allRepo.outputStyles.unselectOutputStyle),
  ),
  deleteOutputStyle: os.deleteOutputStyle.handler(
    styleDraft('agent.output_style.deleted', allRepo.outputStyles.deleteOutputStyle),
  ),
  hooks: os.hooks.handler(
    byAgent('agents.hooks.read', async (c, agent) => ({
      enabled: agent.hooksEnabled,
      config: agent.hooksConfig,
      files: (await allRepo.hooks.listHookFiles(c.db, agent.id)).map(serializeDates),
    })),
  ),
  writeHooksSettings: os.writeHooksSettings.handler(
    byAgent('agents.hooks.write', async (c, agent, { body }) => {
      await s.withDraftVersion(
        c,
        agent.id,
        'agent.hooks.settings.updated',
        (tx) => allRepo.hooks.updateHooksSettings(tx, agent.id, body),
        {
          auditInput: () => ({ enabled: body.enabled }),
        },
      );
      return {
        enabled: body.enabled,
        config: body.config,
        files: (await allRepo.hooks.listHookFiles(c.db, agent.id)).map(serializeDates),
      };
    }),
  ),
  writeHookFile: os.writeHookFile.handler(
    byAgent('agents.hooks.write', async (c, agent, { body }) => {
      const existing = await allRepo.hooks.listHookFiles(c.db, agent.id);
      if (existing.length >= AGENT_HOOK_FILE_LIMIT && !existing.some((f) => f.path === body.path))
        fail('INVALID_INPUT', `hook 脚本最多 ${AGENT_HOOK_FILE_LIMIT} 个，请先删除不用的脚本`);
      return serializeDates(
        await s.withDraftVersion(
          c,
          agent.id,
          'agent.hook.file.updated',
          (tx) => allRepo.hooks.upsertHookFile(tx, agent.id, body),
          {
            auditInput: (w) => ({ path: w.path }),
          },
        ),
      );
    }),
  ),
  deleteHookFile: os.deleteHookFile.handler(async ({ context: c, input: { params, query } }) => {
    await draftTx(
      c,
      params.id,
      'agents.hooks.write',
      'agent.hook.file.deleted',
      (tx, a) => allRepo.hooks.deleteHookFile(tx, a.id, query.path),
      {
        auditInput: () => ({ path: query.path }),
        onMissing: () => fail('NOT_FOUND', 'hook 脚本不存在，可能已被删除；请刷新后重试'),
      },
    );
  }),
  members: os.members.handler(
    byAgent('agents.members.manage', async (c, row) => ({
      ownerBusinessId: row.ownerBusinessId,
      members: await allRepo.access.listAgentMembers(c.db, row.id),
    })),
  ),
  setMember: os.setMember.handler(
    byAgent('agents.members.manage', async (c, row, { params, body }) => {
      if (!(await allRepo.accounts.hasBusinessHistory(c.db, params.businessId)))
        return s.invalid('该业务 ID 尚未登记为人员，无法授权；请先在账户中添加该人员');
      const member = await allRepo.access.setAgentMember(c.db, row.id, {
        businessId: params.businessId,
        canUse: body.canUse,
        canMaintain: body.canMaintain,
      });
      await s.auditAgent(c, 'agent.member.updated', row.id, params.businessId);
      return member;
    }),
  ),
  deleteMember: os.deleteMember.handler(
    byAgent('agents.members.manage', async (c, row, { params }) => {
      if (params.businessId === row.ownerBusinessId)
        return s.invalid('负责人不是可删除的成员行；需要变更负责人请使用转交');
      if (!(await allRepo.access.deleteAgentMember(c.db, row.id, params.businessId)))
        return fail('NOT_FOUND', '该成员不存在，可能已被移除');
      await s.auditAgent(c, 'agent.member.deleted', row.id, params.businessId);
    }),
  ),
  transfer: os.transfer.handler(
    byAgent('agents.transfer', async (c, row, { body }) => {
      const target = await allRepo.accounts.getIdentity(c.db, body.ownerBusinessId);
      if (!target?.accountActive)
        return fail('INVALID_INPUT', '新负责人必须是已登记且未停用的账户');
      const targetAccess = await allRepo.access.getUserAccess(c.db, body.ownerBusinessId);
      const canCreate = targetAccess.grants.some(
        (g) =>
          g.permissionId === 'agents.create' && (g.scope === 'own_data' || g.scope === 'platform'),
      );
      if (!canCreate) return fail('INVALID_INPUT', '新负责人需要具备「创建专家」权限');
      if (!(await allRepo.access.transferAgent(c.db, row.id, body.ownerBusinessId)))
        return notFound('agent');
      await s.auditAgent(c, 'agent.transferred', row.id, body.ownerBusinessId);
      const updated = await s.repo.getAgent(c.db, row.id);
      return updated ? s.agentDetail(c.db, updated) : notFound('agent');
    }),
  ),
  identities: os.identities.handler(async ({ context: c, input: { query } }) => {
    await s.authorizedAgent(c, query.agentId, 'agents.members.manage');
    return allRepo.accounts.listIdentities(c.db, {
      limit: query.limit,
      offset: query.offset,
      ...(query.q === undefined ? {} : { q: query.q }),
    });
  }),
};
