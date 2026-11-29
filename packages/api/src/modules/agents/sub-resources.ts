import { agentsContract } from '@agentport/contract/agents';
import { fail, notFound } from '@agentport/core';
import { repo as allRepo, schema } from '@agentport/db';
import { AGENT_HOOK_FILE_LIMIT } from '@agentport/shared';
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
import { authorizedAgent } from './access.js';
import { auditAgent, invalid, withDraftVersion } from './shared.js';
import { transferAgent } from './use-cases.js';

const STYLE_MISSING_MESSAGE = '该输出风格不存在，可能已被删除';

const os = implement(agentsContract).$context<RequestContext>();

export const subResourceHandlers = {
  memory: os.memory.handler(async ({ context, input: routeInput }) => {
    const row = await authorizedAgent(context, routeInput.params.id, 'agents.memory.read');
    return listMemoryFiles(context.config.WORKSPACES_DIR, row.slug);
  }),
  memoryFile: os.memoryFile.handler(async ({ context, input: routeInput }) => {
    const row = await authorizedAgent(context, routeInput.params.id, 'agents.memory.read');
    const file = await readMemoryFile(
      context.config.WORKSPACES_DIR,
      row.slug,
      routeInput.params.name,
    );
    return file ?? notFound('agent');
  }),
  writeMemory: os.writeMemory.handler(async ({ context, input: routeInput }) => {
    const principal = requireUser(context);
    const row = await authorizedAgent(context, routeInput.params.id, 'agents.memory.write');
    const target = {
      kind: 'agent_memory',
      agentId: row.id,
      name: routeInput.params.name,
    } as const;
    const file = await withMemoryTargetLock(
      context.client,
      target,
      principal.businessId,
      async () => {
        await writeMemoryTargetLocked(context.db, {
          workspacesDir: context.config.WORKSPACES_DIR,
          businessId: principal.businessId,
          target,
          manualContent: routeInput.body.content,
          logger: context.log,
        });
        const written = await readMemoryFile(
          context.config.WORKSPACES_DIR,
          row.slug,
          routeInput.params.name,
        );
        if (!written) throw new Error('memory file disappeared after write');
        return written;
      },
    );
    await auditAgent(context, 'agent.memory.write', row.id, { name: routeInput.params.name });
    return file;
  }),
  deleteMemory: os.deleteMemory.handler(async ({ context, input: routeInput }) => {
    const principal = requireUser(context);
    const row = await authorizedAgent(context, routeInput.params.id, 'agents.memory.write');
    const target = {
      kind: 'agent_memory',
      agentId: row.id,
      name: routeInput.params.name,
    } as const;
    const removed = await withMemoryTargetLock(
      context.client,
      target,
      principal.businessId,
      async () => {
        const current = await readMemoryTarget(
          context.db,
          context.config.WORKSPACES_DIR,
          target,
          principal.businessId,
        );
        if (current.content === null) return false;
        await writeMemoryTargetLocked(context.db, {
          workspacesDir: context.config.WORKSPACES_DIR,
          businessId: principal.businessId,
          target,
          manualContent: null,
          logger: context.log,
        });
        return true;
      },
    );
    if (!removed) return notFound('agent');
    await auditAgent(context, 'agent.memory.delete', row.id, { name: routeInput.params.name });
    return undefined;
  }),
  rules: os.rules.handler(async ({ context, input: routeInput }) => {
    const row = await authorizedAgent(context, routeInput.params.id, 'agents.rules.read');
    return (await allRepo.rules.listRules(context.db, row.id)).map(serializeDates);
  }),
  writeRule: os.writeRule.handler(async ({ context, input: routeInput }) => {
    const principal = requireUser(context);
    const agent = await authorizedAgent(context, routeInput.params.id, 'agents.rules.write');
    const target = {
      kind: 'agent_rule',
      agentId: agent.id,
      slug: routeInput.params.slug,
    } as const;
    const row = await withMemoryTargetLock(
      context.client,
      target,
      principal.businessId,
      async () => {
        await writeMemoryTargetLocked(context.db, {
          workspacesDir: context.config.WORKSPACES_DIR,
          businessId: principal.businessId,
          target,
          after: { content: routeInput.body.content, globs: routeInput.body.globs, index: null },
          logger: context.log,
        });
        const [rule] = await context.db
          .select()
          .from(schema.agentRules)
          .where(
            and(
              eq(schema.agentRules.agentId, agent.id),
              eq(schema.agentRules.slug, routeInput.params.slug),
            ),
          )
          .limit(1);
        if (!rule) throw new Error('rule disappeared after write');
        return rule;
      },
    );
    await auditAgent(context, 'agent.rule.written', agent.id, { slug: row.slug });
    return serializeDates(row);
  }),
  deleteRule: os.deleteRule.handler(async ({ context, input: routeInput }) => {
    const principal = requireUser(context);
    const agent = await authorizedAgent(context, routeInput.params.id, 'agents.rules.write');
    const target = {
      kind: 'agent_rule',
      agentId: agent.id,
      slug: routeInput.params.slug,
    } as const;
    const removed = await withMemoryTargetLock(
      context.client,
      target,
      principal.businessId,
      async () => {
        const [rule] = await context.db
          .select({ id: schema.agentRules.id })
          .from(schema.agentRules)
          .where(
            and(
              eq(schema.agentRules.agentId, agent.id),
              eq(schema.agentRules.slug, routeInput.params.slug),
            ),
          )
          .limit(1);
        if (!rule) return false;
        await writeMemoryTargetLocked(context.db, {
          workspacesDir: context.config.WORKSPACES_DIR,
          businessId: principal.businessId,
          target,
          after: { content: null, globs: '', index: null },
          logger: context.log,
        });
        return true;
      },
    );
    if (!removed) return notFound('agent');
    await auditAgent(context, 'agent.rule.deleted', agent.id, { slug: routeInput.params.slug });
    return undefined;
  }),
  outputStyles: os.outputStyles.handler(async ({ context, input: routeInput }) => {
    const row = await authorizedAgent(context, routeInput.params.id, 'agents.styles.read');
    return (await allRepo.outputStyles.listOutputStyles(context.db, row.id)).map(serializeDates);
  }),
  writeOutputStyle: os.writeOutputStyle.handler(async ({ context, input: routeInput }) => {
    const agent = await authorizedAgent(context, routeInput.params.id, 'agents.styles.write');
    const row = await withDraftVersion(
      context,
      agent.id,
      'agent.output_style.written',
      (tx) =>
        allRepo.outputStyles.upsertOutputStyle(tx, agent.id, {
          slug: routeInput.params.slug,
          ...routeInput.body,
        }),
      { auditInput: (written) => ({ slug: written.slug }) },
    );
    return serializeDates(row);
  }),
  unselectOutputStyle: os.unselectOutputStyle.handler(async ({ context, input: routeInput }) => {
    const agent = await authorizedAgent(context, routeInput.params.id, 'agents.styles.write');
    await withDraftVersion(
      context,
      agent.id,
      'agent.output_style.unselected',
      (tx) => allRepo.outputStyles.unselectOutputStyle(tx, agent.id, routeInput.params.slug),
      {
        auditInput: () => ({ slug: routeInput.params.slug }),
        onMissing: () => fail('NOT_FOUND', STYLE_MISSING_MESSAGE),
      },
    );
    return undefined;
  }),
  deleteOutputStyle: os.deleteOutputStyle.handler(async ({ context, input: routeInput }) => {
    const agent = await authorizedAgent(context, routeInput.params.id, 'agents.styles.write');
    await withDraftVersion(
      context,
      agent.id,
      'agent.output_style.deleted',
      (tx) => allRepo.outputStyles.deleteOutputStyle(tx, agent.id, routeInput.params.slug),
      {
        auditInput: () => ({ slug: routeInput.params.slug }),
        onMissing: () => fail('NOT_FOUND', STYLE_MISSING_MESSAGE),
      },
    );
    return undefined;
  }),
  hooks: os.hooks.handler(async ({ context, input: routeInput }) => {
    const agent = await authorizedAgent(context, routeInput.params.id, 'agents.hooks.read');
    const files = await allRepo.hooks.listHookFiles(context.db, agent.id);
    return {
      enabled: agent.hooksEnabled,
      config: agent.hooksConfig,
      files: files.map(serializeDates),
    };
  }),
  writeHooksSettings: os.writeHooksSettings.handler(async ({ context, input: routeInput }) => {
    const agent = await authorizedAgent(context, routeInput.params.id, 'agents.hooks.write');
    await withDraftVersion(
      context,
      agent.id,
      'agent.hooks.settings.updated',
      (tx) =>
        allRepo.hooks.updateHooksSettings(tx, agent.id, {
          enabled: routeInput.body.enabled,
          config: routeInput.body.config,
        }),
      { auditInput: () => ({ enabled: routeInput.body.enabled }) },
    );
    const files = await allRepo.hooks.listHookFiles(context.db, agent.id);
    return {
      enabled: routeInput.body.enabled,
      config: routeInput.body.config,
      files: files.map(serializeDates),
    };
  }),
  writeHookFile: os.writeHookFile.handler(async ({ context, input: routeInput }) => {
    const agent = await authorizedAgent(context, routeInput.params.id, 'agents.hooks.write');
    const existing = await allRepo.hooks.listHookFiles(context.db, agent.id);
    if (
      existing.length >= AGENT_HOOK_FILE_LIMIT &&
      !existing.some((file) => file.path === routeInput.body.path)
    ) {
      fail('INVALID_INPUT', `hook 脚本最多 ${AGENT_HOOK_FILE_LIMIT} 个，请先删除不用的脚本`);
    }
    const row = await withDraftVersion(
      context,
      agent.id,
      'agent.hook.file.updated',
      (tx) => allRepo.hooks.upsertHookFile(tx, agent.id, routeInput.body),
      { auditInput: (written) => ({ path: written.path }) },
    );
    return serializeDates(row);
  }),
  deleteHookFile: os.deleteHookFile.handler(async ({ context, input: routeInput }) => {
    const agent = await authorizedAgent(context, routeInput.params.id, 'agents.hooks.write');
    await withDraftVersion(
      context,
      agent.id,
      'agent.hook.file.deleted',
      (tx) => allRepo.hooks.deleteHookFile(tx, agent.id, routeInput.query.path),
      {
        auditInput: () => ({ path: routeInput.query.path }),
        onMissing: () => fail('NOT_FOUND', 'hook 脚本不存在，可能已被删除；请刷新后重试'),
      },
    );
    return undefined;
  }),
  members: os.members.handler(async ({ context, input: routeInput }) => {
    const row = await authorizedAgent(context, routeInput.params.id, 'agents.members.manage');
    const members = await allRepo.access.listAgentMembers(context.db, row.id);
    return { ownerBusinessId: row.ownerBusinessId, members };
  }),
  setMember: os.setMember.handler(async ({ context, input: routeInput }) => {
    const row = await authorizedAgent(context, routeInput.params.id, 'agents.members.manage');
    if (!(await allRepo.accounts.hasBusinessHistory(context.db, routeInput.params.businessId))) {
      return invalid('该业务 ID 尚未登记为人员，无法授权；请先在账户中添加该人员');
    }
    const member = await allRepo.access.setAgentMember(context.db, row.id, {
      businessId: routeInput.params.businessId,
      canUse: routeInput.body.canUse,
      canMaintain: routeInput.body.canMaintain,
    });
    await auditAgent(context, 'agent.member.updated', row.id, routeInput.params.businessId);
    return member;
  }),
  deleteMember: os.deleteMember.handler(async ({ context, input: routeInput }) => {
    const row = await authorizedAgent(context, routeInput.params.id, 'agents.members.manage');
    if (routeInput.params.businessId === row.ownerBusinessId) {
      return invalid('负责人不是可删除的成员行；需要变更负责人请使用转交');
    }
    const removed = await allRepo.access.deleteAgentMember(
      context.db,
      row.id,
      routeInput.params.businessId,
    );
    if (!removed) return fail('NOT_FOUND', '该成员不存在，可能已被移除');
    await auditAgent(context, 'agent.member.deleted', row.id, routeInput.params.businessId);
    return undefined;
  }),
  transfer: os.transfer.handler(async ({ context, input: routeInput }) => {
    const principal = requireUser(context);
    const row = await authorizedAgent(context, routeInput.params.id, 'agents.transfer');
    return transferAgent(
      {
        db: context.db,
        log: context.log,
        actor: principal.businessId,
        requestId: context.requestId,
      },
      row,
      routeInput.body.ownerBusinessId,
    );
  }),
  identities: os.identities.handler(async ({ context, input: routeInput }) => {
    await authorizedAgent(context, routeInput.query.agentId, 'agents.members.manage');
    return allRepo.accounts.listIdentities(context.db, {
      limit: routeInput.query.limit,
      offset: routeInput.query.offset,
      ...(routeInput.query.q === undefined ? {} : { q: routeInput.query.q }),
    });
  }),
};
