import type { KnowledgeBase } from '@agentport/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Pencil, Sparkles } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';

import { useTriggerFocus } from '../../lib/dialog-guard.js';
import { formatRelative } from '../../lib/format.js';
import { knowledgeJobErrorText } from '../../lib/knowledge-errors.js';
import { rpc } from '../../lib/orpc.js';
import { isTerminalKnowledgeJob, knowledgeKeys, useKnowledgeJobDetail } from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { FormDialog, TextareaField } from '../form-dialog.js';
import { PageSection } from '../page.js';
import { EmptyState } from '../states.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { splitLines } from './knowledge-common.js';

const profileEditSchema = z.object({
  gist: z.string().max(2000, '概要不能超过 2000 字符'),
  topicsText: z.string(),
  questionsText: z.string(),
});

const splitTopics = (raw: string) =>
  Array.from(
    new Set(
      raw
        .split(/[\n,，]/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ).slice(0, 20);

export function KnowledgeProfileSection({
  base,
  canExecute,
  canUpdate,
  onSearchQuestion,
}: {
  base: KnowledgeBase;
  canExecute: boolean;
  canUpdate: boolean;
  onSearchQuestion?: ((q: string) => void) | undefined;
}) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);
  const handledJobRef = useRef<string | null>(null);
  const { capture: captureEditFocus, finalFocus: editFinalFocus } = useTriggerFocus();

  const jobQuery = useKnowledgeJobDetail(jobId);
  const generating = jobId !== null && !isTerminalKnowledgeJob(jobQuery.data?.status);

  useEffect(() => {
    if (!jobId || handledJobRef.current === jobId || !isTerminalKnowledgeJob(jobQuery.data?.status)) return;
    handledJobRef.current = jobId;
    void queryClient.invalidateQueries({ queryKey: ['knowledge', 'base', base.id] });
    void queryClient.invalidateQueries({ queryKey: knowledgeKeys.jobs(base.id) });
    if (jobQuery.data?.status === 'succeeded') {
      toastSuccess('知识库画像已生成');
    } else {
      toastError(new Error(knowledgeJobErrorText(jobQuery.data?.error) ?? '知识库画像生成失败'));
    }
  }, [jobId, jobQuery.data?.status, jobQuery.data?.error, queryClient, base.id]);

  const generateProfile = useMutation({
    mutationFn: () => rpc.knowledge.bases.generateProfile({ params: { baseId: base.id } }),
    onSuccess: (res) => {
      setJobId(res.jobId);
      void queryClient.invalidateQueries({ queryKey: knowledgeKeys.jobs(base.id) });
      toastSuccess('已提交知识库画像生成任务');
    },
    onError: toastError,
  });

  const updateProfile = useMutation({
    mutationFn: (body: { gist: string; topics: string[]; sampleQuestions: string[] }) =>
      rpc.knowledge.bases.updateProfile({ params: { baseId: base.id }, body }),
    onSuccess: (updated) => {
      queryClient.setQueryData(['knowledge', 'base', base.id], updated);
      void queryClient.invalidateQueries({ queryKey: knowledgeKeys.bases });
      toastSuccess('知识库画像已保存');
    },
    onError: toastError,
  });

  const profile = base.settings.profile;
  const busyGen = generateProfile.isPending || generating;

  return (
    <>
      <PageSection
        title="知识库画像"
        actions={
          canExecute || canUpdate ? (
            <>
              {canExecute && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busyGen}
                  aria-busy={busyGen}
                  onClick={() => generateProfile.mutate()}
                >
                  <Sparkles data-icon="inline-start" aria-hidden="true" />
                  {busyGen ? '生成中…' : 'AI 生成画像'}
                </Button>
              )}
              {canUpdate && (
                <Button
                  ref={captureEditFocus}
                  variant="ghost"
                  size="sm"
                  disabled={busyGen}
                  onClick={() => setEditing(true)}
                >
                  <Pencil data-icon="inline-start" aria-hidden="true" />
                  手动编辑
                </Button>
              )}
            </>
          ) : undefined
        }
      >
        {!profile ? (
          <EmptyState
            variant="idle"
            scale="inline"
            icon={<Sparkles aria-hidden="true" />}
            title="尚未生成知识库画像"
            description="基于库内文档自动提炼概要、核心主题与典型问题，辅助专家路由与检索测试。"
          />
        ) : (
          <div className="flex min-w-0 flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <StatusBadge tone="outline">{profile.origin === 'auto' ? 'AI 生成' : '人工编辑'}</StatusBadge>
              <span>更新于 {formatRelative(profile.updatedAt)}</span>
            </div>
            {profile.gist && (
              <p className="min-w-0 whitespace-pre-wrap text-sm leading-relaxed text-fg">{profile.gist}</p>
            )}
            {profile.topics.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-muted-foreground">核心主题</span>
                <div className="flex flex-wrap gap-1.5">
                  {profile.topics.map((topic) => (
                    <span key={topic} className="rounded-tag border border-line bg-sunken px-2 py-0.5 text-xs text-fg">
                      {topic}
                    </span>
                  ))}
                </div>
              </div>
            )}
            {profile.sampleQuestions.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-muted-foreground">典型问题</span>
                <ul className="flex flex-col gap-1">
                  {profile.sampleQuestions.map((question) => (
                    <li key={question} className="text-sm text-fg">
                      {onSearchQuestion ? (
                        <button
                          type="button"
                          onClick={() => onSearchQuestion(question)}
                          className="text-left text-sm text-fg underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          {question}
                        </button>
                      ) : (
                        question
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </PageSection>

      {editing && (
        <FormDialog
          title="编辑知识库画像"
          className="max-w-xl sm:max-w-xl"
          schema={profileEditSchema}
          draft="知识库画像草稿会丢失。"
          submitLabel="保存画像"
          pendingLabel="保存中…"
          finalFocus={editFinalFocus}
          onClose={() => setEditing(false)}
          defaultValues={{
            gist: profile?.gist ?? '',
            topicsText: profile?.topics.join(', ') ?? '',
            questionsText: profile?.sampleQuestions.join('\n') ?? '',
          }}
          onSubmit={async (v) => {
            await updateProfile.mutateAsync({
              gist: v.gist.trim(),
              topics: splitTopics(v.topicsText),
              sampleQuestions: splitLines(v.questionsText).slice(0, 20),
            });
          }}
        >
          {(form, { pending }) => (
            <>
              <TextareaField
                control={form.control}
                name="gist"
                label="概要"
                rows={4}
                disabled={pending}
                placeholder="概括本知识库覆盖的业务范围与文档内容…"
              />
              <TextareaField
                control={form.control}
                name="topicsText"
                label="核心主题"
                rows={2}
                disabled={pending}
                placeholder="用逗号或换行分隔，最多 20 个"
              />
              <TextareaField
                control={form.control}
                name="questionsText"
                label="典型问题"
                rows={4}
                disabled={pending}
                placeholder="每行一个典型问题，最多 20 个"
              />
            </>
          )}
        </FormDialog>
      )}
    </>
  );
}
