import { isTypeId } from '@agentport/shared';
import { useMutation } from '@tanstack/react-query';
import { Watch } from 'react-hook-form';
import { z } from 'zod';

import { rpc } from '../../../lib/orpc.js';
import * as Q from '../../../lib/queries.js';
import { toastSuccess } from '../../../lib/toast.js';
import { toOpts } from '../../filter-select.js';
import { FormDialog, FormField, SelectField, TextareaField } from '../../form-dialog.js';

const MODE_OPTS = toOpts({ document: '文档', faq: 'FAQ 问答' });

const saveKbSchema = z
  .object({
    baseId: z.string().min(1, '请选择目标知识库'),
    mode: z.enum(['document', 'faq']),
    title: z.string().trim().min(1, '请填写标题').max(300),
    content: z.string().max(200_000),
    question: z.string().trim().max(500),
    answer: z.string().max(20_000),
  })
  .superRefine((v, ctx) => {
    if (v.mode === 'document' && v.content.trim().length === 0) {
      ctx.addIssue({ code: 'custom', path: ['content'], message: '正文不能为空' });
    }
    if (v.mode === 'faq') {
      if (!v.question.trim()) ctx.addIssue({ code: 'custom', path: ['question'], message: '请填写标准问题' });
      if (!v.answer.trim()) ctx.addIssue({ code: 'custom', path: ['answer'], message: '请填写答案内容' });
    }
  });

export interface SaveToKnowledgeTarget {
  title: string;
  question: string;
  answer: string;
  conversationId: string | null;
  messageId: string | null;
  trigger: HTMLElement | null;
}

export function SaveToKnowledgeDialog(p: {
  target: SaveToKnowledgeTarget;
  fallbackFocus: () => HTMLElement | null;
  onClose: () => void;
}) {
  const kbs = Q.useKnowledgeBases();
  const activeKbs = (kbs.data ?? []).filter((kb) => kb.status === 'active');
  const kbOpts = activeKbs.map((kb) => ({ value: kb.id, label: kb.name }));

  const save = useMutation({
    mutationFn: (body: Parameters<typeof rpc.chat.saveToKnowledge>[0]['body']) => rpc.chat.saveToKnowledge({ body }),
  });

  const defaultTitle = (p.target.title.trim() || p.target.question.trim() || '对话知识沉淀').slice(0, 120);

  return (
    <FormDialog
      title="沉淀到知识库"
      description="将本轮回答保存为文档或 FAQ 条目，提交后将自动进入知识库索引流程。"
      draft="当前编辑的知识内容会丢失。"
      submitLabel="沉淀入库"
      pendingLabel="提交中…"
      onClose={p.onClose}
      schema={saveKbSchema}
      defaultValues={{
        baseId: kbOpts[0]?.value ?? '',
        mode: 'document',
        title: defaultTitle,
        content: p.target.answer,
        question: p.target.question.slice(0, 500),
        answer: p.target.answer.slice(0, 20_000),
      }}
      finalFocus={() => (p.target.trigger?.isConnected ? p.target.trigger : p.fallbackFocus())}
      onSubmit={async (v) => {
        await save.mutateAsync({
          baseId: v.baseId,
          mode: v.mode,
          title: v.title,
          content: v.mode === 'document' ? v.content : v.answer,
          ...(v.mode === 'faq' ? { question: v.question, answer: v.answer } : {}),
          ...(p.target.conversationId && isTypeId('conversation', p.target.conversationId)
            ? { sourceConversationId: p.target.conversationId }
            : {}),
          ...(p.target.messageId && isTypeId('message', p.target.messageId)
            ? { sourceMessageId: p.target.messageId }
            : {}),
        });
        toastSuccess('已沉淀到知识库，正在后台索引');
      }}
    >
      {(form, { pending }) => {
        const fp = { control: form.control, disabled: pending };
        return (
          <>
            <SelectField
              {...fp}
              name="baseId"
              label="目标知识库"
              required
              options={
                kbOpts.length > 0 ? kbOpts : [{ value: '', label: kbs.isPending ? '加载知识库中…' : '暂无可用知识库' }]
              }
              placeholder={kbs.isPending ? '加载知识库中…' : '选择知识库'}
              disabled={pending || kbs.isPending || kbOpts.length === 0}
            />
            <SelectField {...fp} name="mode" label="沉淀格式" options={MODE_OPTS} />
            <FormField {...fp} name="title" label="标题" required />
            <Watch
              control={form.control}
              name="mode"
              render={(mode) =>
                mode === 'faq' ? (
                  <>
                    <FormField {...fp} name="question" label="标准问题" required placeholder="输入用户常问的问题" />
                    <TextareaField {...fp} name="answer" label="标准答案" required rows={6} />
                  </>
                ) : (
                  <TextareaField {...fp} name="content" label="文档正文（Markdown）" required rows={7} />
                )
              }
            />
          </>
        );
      }}
    </FormDialog>
  );
}
