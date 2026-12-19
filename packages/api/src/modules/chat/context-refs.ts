import { fail } from '@agentport/core';
import { repo } from '@agentport/db';
import * as S from '@agentport/shared';

import { requireResource } from '../../http/access.js';
import type { RequestContext as Ctx } from '../../http/context.js';

export type ResolvedContextRef =
  | { kind: 'knowledge_base'; id: string; label: string }
  | { kind: 'knowledge_document'; id: string; label: string; baseId: string; baseName: string }
  | { kind: 'skill'; id: string; label: string; slug: string };

const sanitizeLabel = (value: string) => value.replace(/[\r\n]+/g, ' ').trim();

export function formatContextRefsBlock(refs: readonly ResolvedContextRef[]): string {
  if (refs.length === 0) return '';
  const lines = [
    '[User Referenced Context]',
    'The user explicitly referenced the following resources in this turn. Prioritize consulting or applying them (using knowledge_search / knowledge_read or the referenced skill):',
  ];
  for (const ref of refs) {
    if (ref.kind === 'knowledge_base') {
      lines.push(`- Knowledge Base: ${sanitizeLabel(ref.label)} (baseId: ${ref.id})`);
    } else if (ref.kind === 'knowledge_document') {
      lines.push(
        `- Knowledge Document: ${sanitizeLabel(ref.label)} (documentId: ${ref.id}, baseId: ${ref.baseId}, baseName: ${sanitizeLabel(ref.baseName)})`,
      );
    } else {
      lines.push(`- Skill: ${sanitizeLabel(ref.label)} (slug: ${ref.slug}, skillId: ${ref.id})`);
    }
  }
  lines.push('[/User Referenced Context]');
  return lines.join('\n');
}

export async function resolveContextRefs(
  c: Ctx,
  refs: readonly S.ChatContextRef[] | undefined,
): Promise<{ promptPrefix: string; resolved: ResolvedContextRef[] }> {
  if (!refs || refs.length === 0) return { promptPrefix: '', resolved: [] };
  const seen = new Set<string>();
  const unique: S.ChatContextRef[] = [];
  for (const ref of refs) {
    const key = `${ref.kind}:${ref.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(ref);
  }

  const resolved: ResolvedContextRef[] = [];
  for (const ref of unique) {
    if (ref.kind === 'knowledge_base') {
      if (!S.isTypeId('knowledgeBase', ref.id)) {
        fail('INVALID_INPUT', '引用的知识库 ID 不合法', { path: '/body/contextRefs' });
      }
      const base = await requireResource(
        c,
        await repo.knowledge.getBase(c.db, ref.id),
        'knowledge.read',
        'knowledge_base',
        'read',
        '引用的知识库不存在或无权访问',
      );
      resolved.push({ kind: 'knowledge_base', id: base.id, label: base.name });
      continue;
    }

    if (ref.kind === 'knowledge_document') {
      if (!S.isTypeId('knowledgeDocument', ref.id)) {
        fail('INVALID_INPUT', '引用的文档 ID 不合法', { path: '/body/contextRefs' });
      }
      const doc = await repo.knowledge.getDocument(c.db, ref.id);
      if (!doc) fail('NOT_FOUND', '引用的文档不存在或无权访问');
      const base = await requireResource(
        c,
        await repo.knowledge.getBase(c.db, doc.baseId),
        'knowledge.read',
        'knowledge_base',
        'read',
        '引用的文档不存在或无权访问',
      );
      resolved.push({ kind: 'knowledge_document', id: doc.id, label: doc.title, baseId: base.id, baseName: base.name });
      continue;
    }

    if (!S.isTypeId('skill', ref.id)) {
      fail('INVALID_INPUT', '引用的技能 ID 不合法', { path: '/body/contextRefs' });
    }
    const skill = await requireResource(
      c,
      await repo.servers.getSkill(c.db, ref.id),
      'skills.read',
      'skill',
      'read',
      '引用的技能不存在或无权访问',
    );
    resolved.push({ kind: 'skill', id: skill.id, label: skill.name, slug: skill.slug });
  }

  return { promptPrefix: formatContextRefsBlock(resolved), resolved };
}
