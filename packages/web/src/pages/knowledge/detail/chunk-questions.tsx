import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Check, HelpCircle, Plus, X } from 'lucide-react';
import { useState } from 'react';

import { keyedEntries } from '../../../components/knowledge/knowledge-common.js';
import { Button } from '../../../components/ui/button.js';
import { Input } from '../../../components/ui/input.js';
import type { KnowledgeChunk } from '../../../lib/api.js';
import { isImeComposing } from '../../../lib/ime.js';
import { rpc } from '../../../lib/orpc.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';

const MAX_QUESTIONS = 20;
const MAX_QUESTION_LEN = 500;

export function ChunkQuestionsEditor({
  documentId,
  chunk,
  canEdit,
}: {
  documentId: string;
  chunk: KnowledgeChunk;
  canEdit: boolean;
}) {
  const queryClient = useQueryClient();
  const questions = chunk.generatedQuestions ?? [];
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState('');
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [editDraft, setEditDraft] = useState('');

  const updateQuestions = useMutation({
    mutationFn: (next: string[]) =>
      rpc.knowledge.chunks.updateQuestions({ params: { chunkId: chunk.id }, body: { questions: next } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['knowledge', 'chunks', documentId] });
      toastSuccess('分块问题已更新');
    },
    onError: toastError,
  });

  const saveNext = async (next: string[], after?: () => void) => {
    try {
      await updateQuestions.mutateAsync(next);
      after?.();
    } catch {
      // Handled by mutation onError
    }
  };

  const commitAdd = () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    if (questions.includes(trimmed)) {
      toastError(new Error('该问题已存在'));
      return;
    }
    void saveNext([...questions, trimmed], () => {
      setDraft('');
      setAdding(false);
    });
  };

  const commitEdit = (index: number) => {
    const trimmed = editDraft.trim();
    if (!trimmed) return;
    if (trimmed === questions[index]) {
      setEditingIndex(null);
      return;
    }
    const next = questions.map((q, i) => (i === index ? trimmed : q));
    void saveNext(next, () => setEditingIndex(null));
  };

  const removeAt = (index: number) => {
    const next = questions.filter((_, i) => i !== index);
    void saveNext(next);
  };

  if (!questions.length && !canEdit) return null;

  return (
    <div className="mt-1.5 flex min-w-0 flex-col gap-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {questions.length > 0 && (
          <span className="inline-flex items-center gap-1 text-2xs text-muted-foreground">
            <HelpCircle className="size-3" aria-hidden="true" />
            检索问题
          </span>
        )}
        {keyedEntries(questions, 'q').map((entry, idx) =>
          editingIndex === idx && canEdit ? (
            <div key={entry.key} className="flex min-w-0 flex-1 items-center gap-1 sm:max-w-sm">
              <Input
                value={editDraft}
                maxLength={MAX_QUESTION_LEN}
                disabled={updateQuestions.isPending}
                aria-label={`编辑第 ${idx + 1} 个检索问题`}
                className="h-7 text-xs"
                onChange={(e) => setEditDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    commitEdit(idx);
                  } else if (e.key === 'Escape') {
                    setEditingIndex(null);
                  }
                }}
              />
              <Button
                type="button"
                variant="outline"
                size="icon-xs"
                aria-label="保存问题"
                disabled={updateQuestions.isPending || !editDraft.trim()}
                onClick={() => commitEdit(idx)}
              >
                <Check className="size-3" aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="取消编辑"
                disabled={updateQuestions.isPending}
                onClick={() => setEditingIndex(null)}
              >
                <X className="size-3" aria-hidden="true" />
              </Button>
            </div>
          ) : (
            <span
              key={entry.key}
              className="inline-flex max-w-full items-center gap-1 rounded-tag border border-line bg-sunken px-2 py-0.5 text-xs text-fg"
            >
              {canEdit ? (
                <button
                  type="button"
                  disabled={updateQuestions.isPending}
                  onClick={() => {
                    setEditingIndex(idx);
                    setEditDraft(entry.line);
                  }}
                  className="max-w-[280px] truncate text-left hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  title={`${entry.line}（点击编辑）`}
                >
                  {entry.line}
                </button>
              ) : (
                <span className="max-w-[280px] truncate" title={entry.line}>
                  {entry.line}
                </span>
              )}
              {canEdit && (
                <button
                  type="button"
                  disabled={updateQuestions.isPending}
                  aria-label={`删除问题「${entry.line}」`}
                  onClick={() => removeAt(idx)}
                  className="shrink-0 rounded-sm text-muted-foreground hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              )}
            </span>
          ),
        )}
        {canEdit && !adding && questions.length < MAX_QUESTIONS && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={updateQuestions.isPending}
            onClick={() => {
              setAdding(true);
              setDraft('');
            }}
          >
            <Plus className="size-3" aria-hidden="true" />
            添加问题
          </Button>
        )}
      </div>
      {canEdit && adding && (
        <div className="flex min-w-0 max-w-md items-center gap-1.5">
          <Input
            value={draft}
            maxLength={MAX_QUESTION_LEN}
            disabled={updateQuestions.isPending}
            placeholder="输入关联检索问题，回车保存…"
            aria-label="新增检索问题"
            className="h-7 text-xs"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                commitAdd();
              } else if (e.key === 'Escape') {
                setAdding(false);
                setDraft('');
              }
            }}
          />
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={updateQuestions.isPending || !draft.trim()}
            aria-busy={updateQuestions.isPending}
            onClick={commitAdd}
          >
            保存
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={updateQuestions.isPending}
            onClick={() => {
              setAdding(false);
              setDraft('');
            }}
          >
            取消
          </Button>
        </div>
      )}
    </div>
  );
}
