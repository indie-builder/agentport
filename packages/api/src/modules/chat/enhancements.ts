import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

import * as C from '@agentport/core';
import { fail } from '@agentport/core';
import { isRecord } from '@agentport/core/record';
import { newId, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { and, eq, inArray } from 'drizzle-orm';

import { domainAudit } from '../../http/audit.js';
import type { RequestContext as Ctx } from '../../http/context.js';
import * as M from '../knowledge/common.js';
import { normalizeFaqEntry } from '../knowledge/faq-io.js';
import * as A from './access.js';

const K = repo.knowledge;
const auditConv = domainAudit('conversation');
const RESTRICTED_EXPORT_MESSAGE = '该会话包含受限数据域查询结果，禁止导出对话内容';
const RESTRICTED_SAVE_MESSAGE = '该会话包含受限数据域查询结果，禁止沉淀到知识库';

export interface SaveToKnowledgeInput {
  baseId: string;
  mode: 'document' | 'faq';
  title: string;
  content: string;
  question?: string | undefined;
  answer?: string | undefined;
  folderId?: string | null | undefined;
  sourceConversationId?: string | undefined;
  sourceMessageId?: string | undefined;
}

const safeFilenameStem = (title: string, fallback: string) =>
  title
    .replace(/[\p{Cc}\\/:*?"<>|]/gu, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80) || fallback;

export async function saveChatToKnowledge(c: Ctx, body: SaveToKnowledgeInput) {
  const base = await M.authBase(c, body.baseId, 'knowledge.content.manage');
  if (base.status !== 'active') fail('CONFLICT', '知识库已禁用，启用后再保存内容');
  if (body.folderId) await M.assertFolderInBase(c.db, base.id, body.folderId);

  let sourceConversationId = body.sourceConversationId;
  if (body.sourceMessageId !== undefined) {
    const [srcMsg] = await c.db
      .select({ conversationId: schema.messages.conversationId })
      .from(schema.messages)
      .where(eq(schema.messages.id, body.sourceMessageId))
      .limit(1);
    if (!srcMsg) fail('NOT_FOUND', '来源消息不存在');
    if (sourceConversationId !== undefined && srcMsg.conversationId !== sourceConversationId) {
      fail('INVALID_INPUT', '来源消息不属于指定的会话', { path: '/body/sourceMessageId' });
    }
    sourceConversationId = srcMsg.conversationId;
  }

  if (sourceConversationId !== undefined) {
    const conv = await A.loadReadableConversation(c, sourceConversationId);
    if (conv.dataDomainRestricted || (await repo.chat.isConversationDataDomainRestricted(c.db, conv.id))) {
      fail('FORBIDDEN', RESTRICTED_SAVE_MESSAGE);
    }
  }

  const sourceMeta = {
    baseId: base.id,
    mode: body.mode,
    title: body.title,
    sourceConversationId: body.sourceConversationId ?? null,
    sourceMessageId: body.sourceMessageId ?? null,
  };

  if (body.mode === 'document') {
    const filename = `${safeFilenameStem(body.title, 'chat-note')}.md`;
    return M.ingestNewDocument(c, {
      baseId: base.id,
      folderId: body.folderId ?? null,
      title: body.title,
      sourceType: 'manual',
      mimeType: 'text/markdown',
      originalFilename: filename,
      data: Buffer.from(body.content, 'utf8'),
      withInput: true,
      auditAction: 'knowledge.document.saved_from_chat',
      auditInput: sourceMeta,
    });
  }

  const question = body.question?.trim() || body.title.trim();
  const answer = body.answer?.trim() || body.content.trim();
  const normalized = normalizeFaqEntry({
    question,
    answers: [answer],
    similarQuestions: [],
    negativeQuestions: [],
    answerStrategy: 'all',
    isRecommended: true,
    enabled: true,
  });
  if (!normalized.entry) fail('INVALID_INPUT', normalized.issues[0]?.message ?? 'FAQ 内容不合法');
  const { enabled: _enabled, ...faq } = normalized.entry;

  await repo.governance.assertKnowledgeDocumentQuota(c.db, base.id);
  const docId = newId('knowledgeDocument');
  const versionId = newId('knowledgeVersion');
  const md = [`# ${faq.question}`, ...faq.answers.filter((a) => a.trim())].join('\n\n');
  const json = JSON.stringify(faq, null, 2);
  const originalFilename = `${safeFilenameStem(body.title, 'chat-faq')}.faq.json`;
  const kbDir = c.config.KNOWLEDGE_DIR;

  const job = await M.withTrackedCleanup(async (track) => {
    const blobSha256 = await M.storeBlob(kbDir, Buffer.from(json, 'utf8'));
    const mdPath = C.knowledgeVersionMarkdownPath(kbDir, docId, versionId);
    track(C.knowledgeDocumentDir(kbDir, docId));
    await mkdir(dirname(mdPath), { recursive: true });
    await Bun.write(mdPath, md);

    return c.db.transaction(async (tx) => {
      await M.lockBaseForQuotaTx(tx, base.id);
      await repo.governance.assertKnowledgeDocumentQuota(tx, base.id);
      await K.createDocument(tx, {
        id: docId,
        baseId: base.id,
        folderId: body.folderId ?? null,
        title: body.title,
        sourceType: 'manual',
        contentKind: 'faq',
        mimeType: 'application/json',
        sizeBytes: Buffer.byteLength(json, 'utf8'),
        metadata: { originalFilename },
      });
      const input = {
        blobSha256,
        filename: originalFilename,
        mimeType: 'application/json',
        expectedCurrentVersionId: null,
      };
      const createdJob = await M.createJob(
        tx,
        { type: 'ingest', documentId: docId, publish: 'automatic', versionId, input },
        base.id,
        docId,
      );
      await K.createVersion(tx, {
        id: versionId,
        documentId: docId,
        origin: 'faq',
        parentVersionId: null,
        blobSha256,
        markdownSha256: C.sha256Hex(md),
        originalFilename,
        mimeType: 'application/json',
        sizeBytes: Buffer.byteLength(json, 'utf8'),
        sourceRevision: null,
        parseStatus: 'parsed',
        pageMap: [],
        images: [],
        metadata: { publication: 'automatic', indexingJobId: createdJob.id },
        faq,
        embeddingProfileId: base.embeddingProfileId,
      });
      await M.writeAuditTx(tx, c, 'knowledge.faq.saved_from_chat', docId, sourceMeta);
      return createdJob;
    });
  });

  await M.enqueueAfterCommit(c.log, job);
  await repo.governance.notifyKnowledgeDocumentQuota(c.db, base.id);
  return { documentId: docId, jobId: job.id };
}

type CitationEntry = {
  title: string;
  heading?: string | null | undefined;
  quote?: string | undefined;
  sourceUrl?: string | null | undefined;
};

function extractCitationsFromContent(content: unknown): CitationEntry[] {
  const out: CitationEntry[] = [];
  const seen = new Set<string>();
  const pushHit = (hit: unknown) => {
    if (!isRecord(hit) || typeof hit.title !== 'string') return;
    const docKey = typeof hit.documentId === 'string' ? hit.documentId : hit.title;
    const chunkKey = typeof hit.chunkId === 'string' ? hit.chunkId : typeof hit.heading === 'string' ? hit.heading : '';
    const key = `${docKey}:${chunkKey}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({
      title: hit.title,
      heading: typeof hit.heading === 'string' ? hit.heading : null,
      quote: typeof hit.quote === 'string' ? hit.quote.slice(0, 160) : undefined,
      sourceUrl: typeof hit.sourceUrl === 'string' ? hit.sourceUrl : null,
    });
  };
  const inspectText = (raw: string) => {
    if (!raw.includes('"hits"') && !raw.includes('"citations"')) return;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) return;
      if (Array.isArray(parsed.hits)) for (const h of parsed.hits) pushHit(h);
      if (Array.isArray(parsed.citations)) for (const h of parsed.citations) pushHit(h);
    } catch {}
  };
  const walk = (node: unknown) => {
    if (typeof node === 'string') {
      inspectText(node);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (!isRecord(node)) return;
    if (Array.isArray(node.hits)) for (const h of node.hits) pushHit(h);
    if (Array.isArray(node.citations)) for (const h of node.citations) pushHit(h);
    if (typeof node.content === 'string') inspectText(node.content);
    else if (node.content !== undefined) walk(node.content);
    if (typeof node.text === 'string' && node.type === 'tool_result') inspectText(node.text);
  };
  walk(content);
  return out;
}

export interface ExportConversationData {
  id: string;
  title: string;
  agentName: string;
  exportedAt: Date;
  messages: ReadonlyArray<{ role: string; content: unknown; createdAt: Date }>;
}

export function renderConversationMarkdown(data: ExportConversationData): { filename: string; markdown: string } {
  const lines: string[] = [
    `# ${data.title}`,
    '',
    `- **智能体**：${data.agentName}`,
    `- **会话 ID**：\`${data.id}\``,
    `- **导出时间**：${data.exportedAt.toISOString()}`,
    '',
    '---',
    '',
  ];

  let pendingCitations: CitationEntry[] = [];
  for (const msg of data.messages) {
    if (msg.role === 'tool') {
      pendingCitations.push(...extractCitationsFromContent(msg.content));
      continue;
    }
    if (msg.role !== 'user' && msg.role !== 'assistant') continue;
    const text = repo.chat.messageText(msg.content)?.trim() ?? '';
    const attachments = S.messageAttachments(msg.content);
    const citations =
      msg.role === 'assistant' ? [...pendingCitations, ...extractCitationsFromContent(msg.content)] : [];
    if (msg.role === 'assistant') pendingCitations = [];

    if (!text && attachments.length === 0 && citations.length === 0) continue;
    const roleLabel = msg.role === 'user' ? '用户' : '助手';
    lines.push(`## ${roleLabel}（${msg.createdAt.toISOString()}）`, '');
    if (text) lines.push(text, '');
    if (attachments.length > 0) {
      lines.push('**附件**：');
      for (const att of attachments) lines.push(`- ${att.filename} (${att.mimeType})`);
      lines.push('');
    }
    if (citations.length > 0) {
      lines.push('**参考来源**：');
      for (const [idx, cite] of citations.entries()) {
        const suffix = cite.heading ? ` — ${cite.heading}` : '';
        const link = cite.sourceUrl ? ` ([来源](${cite.sourceUrl}))` : '';
        lines.push(`${idx + 1}. ${cite.title}${suffix}${link}`);
      }
      lines.push('');
    }
  }

  const filename = `${safeFilenameStem(data.title, data.id)}.md`;
  return { filename, markdown: lines.join('\n').trimEnd() + '\n' };
}

export async function exportConversation(c: Ctx, conversationId: string) {
  const conv = await A.loadReadableConversation(c, conversationId);
  if (conv.dataDomainRestricted || (await repo.chat.isConversationDataDomainRestricted(c.db, conv.id))) {
    fail('FORBIDDEN', RESTRICTED_EXPORT_MESSAGE);
  }
  const [agent, messages] = await Promise.all([
    repo.agents.getAgent(c.db, conv.agentId),
    repo.chat.listMessages(c.db, conv.id),
  ]);
  const exported = renderConversationMarkdown({
    id: conv.id,
    title: conv.title,
    agentName: agent?.name ?? '智能体',
    exportedAt: new Date(),
    messages,
  });
  await auditConv(c, 'exported', conv.id, { format: 'markdown', messageCount: messages.length });
  return exported;
}

const CJK_RE = /[\u4e00-\u9fff]/;

function extractTopicsFromMarkdown(text: string): string[] {
  const topics: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const cleaned = raw
      .replace(/[*_`#[\]()]/g, '')
      .replace(/^\d+[.)、]\s*/, '')
      .replace(/^[-•]\s*/, '')
      .trim();
    if (cleaned.length < 2 || cleaned.length > 28) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    topics.push(cleaned);
  };
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    if (/^#{1,4}\s+/.test(t)) add(t.replace(/^#{1,4}\s+/, ''));
    else if (/^\*\*([^*]{2,28})\*\*/.test(t)) {
      const m = /^\*\*([^*]{2,28})\*\*/.exec(t);
      if (m?.[1]) add(m[1]);
    }
    if (topics.length >= 4) break;
  }
  return topics;
}

export function deriveFollowUpSuggestions(input: {
  lastAssistantText: string;
  recentUserTexts: readonly string[];
  sampleQuestions?: readonly string[];
}): string[] {
  const combined = `${input.lastAssistantText}\n${input.recentUserTexts.join('\n')}`;
  const isZh = CJK_RE.test(combined) || combined.trim().length === 0;
  const asked = new Set(input.recentUserTexts.map((t) => t.trim().toLowerCase()));
  const suggestions: string[] = [];
  const push = (q: string) => {
    const trimmed = q.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (asked.has(key) || suggestions.some((s) => s.toLowerCase() === key)) return;
    suggestions.push(trimmed);
  };

  for (const q of input.sampleQuestions ?? []) {
    push(q);
    if (suggestions.length >= 2) break;
  }

  const topics = extractTopicsFromMarkdown(input.lastAssistantText);
  if (topics[0]) {
    push(isZh ? `能详细展开说明「${topics[0]}」的具体步骤吗？` : `Can you walk through "${topics[0]}" in more detail?`);
  }
  if (topics[1]) {
    push(
      isZh
        ? `关于「${topics[1]}」有哪些常见注意事项或边界情况？`
        : `What are common caveats or edge cases for "${topics[1]}"?`,
    );
  }

  const fallbacks = isZh
    ? ['可以结合一个具体示例说明吗？', '有哪些常见风险或需要注意的边界条件？', '下一步建议如何落地执行？']
    : [
        'Can you illustrate this with a concrete example?',
        'What are the key risks or edge cases to watch out for?',
        'What should the recommended next steps be?',
      ];
  for (const fb of fallbacks) {
    if (suggestions.length >= 3) break;
    push(fb);
  }

  return suggestions.slice(0, 4);
}

export async function getFollowUpSuggestions(c: Ctx, conversationId: string): Promise<{ suggestions: string[] }> {
  const conv = await A.loadReadableConversation(c, conversationId);
  const [recentMessages, serverIds] = await Promise.all([
    repo.chat.listMessages(c.db, conv.id, { limit: 8 }),
    repo.agents.getAgentServerIds(c.db, conv.agentId),
  ]);

  let sampleQuestions: string[] = [];
  if (serverIds.length > 0) {
    const bases = await c.db
      .select({ settings: schema.knowledgeBases.settings })
      .from(schema.knowledgeBases)
      .where(and(inArray(schema.knowledgeBases.serverId, serverIds), eq(schema.knowledgeBases.status, 'active')))
      .limit(5);
    sampleQuestions = bases.flatMap((b) => b.settings.profile?.sampleQuestions ?? []);
  }

  const msgs = recentMessages ?? [];
  const lastAssistant = [...msgs].reverse().find((m) => m.role === 'assistant');
  const lastAssistantText = lastAssistant ? (repo.chat.messageText(lastAssistant.content) ?? '') : '';
  const recentUserTexts = msgs
    .filter((m) => m.role === 'user')
    .map((m) => repo.chat.messageText(m.content) ?? '')
    .filter(Boolean);

  return {
    suggestions: deriveFollowUpSuggestions({ lastAssistantText, recentUserTexts, sampleQuestions }),
  };
}
