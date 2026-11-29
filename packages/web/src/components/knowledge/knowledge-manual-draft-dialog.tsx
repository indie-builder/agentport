import { useEffect, useRef, useState } from 'react';
import type { KnowledgeManualDraft } from '../../lib/api.js';
import { errorMessage } from '../../lib/api.js';
import { knowledgeJobErrorText } from '../../lib/knowledge-errors.js';
import {
  isTerminalKnowledgeJob,
  useKnowledgeDocumentJob,
  useKnowledgeDocumentManual,
  useSaveKnowledgeDocumentManual,
} from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { FormDialog, FormField } from '../form-fields.js';
import { SourceEditor } from '../source-editor.js';
import { ErrorState, LoadingState } from '../states.js';
import { Button } from '../ui/button.js';

export function ManualDraftDialog({
  baseId,
  documentId,
  title,
  onClose,
}: {
  baseId: string;
  documentId: string;
  title: string;
  onClose: () => void;
}) {
  const manual = useKnowledgeDocumentManual(documentId);
  const save = useSaveKnowledgeDocumentManual(baseId);
  const [content, setContent] = useState('');
  const [initial, setInitial] = useState<KnowledgeManualDraft | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const settledRef = useRef<string | null>(null);
  const finishRef = useRef<() => void>(onClose);
  const fresh = manual.isSuccess && manual.isFetchedAfterMount;
  const pendingJobId = fresh ? (manual.data?.pendingJobId ?? null) : null;
  const trackedId = jobId ?? pendingJobId;
  const job = useKnowledgeDocumentJob(baseId, documentId, trackedId);
  const phase = save.isPending
    ? 'saving'
    : !fresh
      ? manual.isError
        ? 'manual-error'
        : 'checking'
      : trackedId === null
        ? initial === null
          ? 'loading'
          : 'editing'
        : job.isError
          ? 'job-error'
          : job.data === undefined
            ? 'checking'
            : isTerminalKnowledgeJob(job.data.status)
              ? 'editing'
              : job.data.status === 'running'
                ? 'running'
                : 'queued';
  const pending = phase === 'saving';
  const canSave = phase === 'editing' && trackedId === null;
  const draft = manual.data;
  const dirty = saved !== null && content !== saved;

  useEffect(() => {
    if (!fresh || draft === undefined || initial !== null) return;
    setContent(draft.content);
    setInitial(draft);
    setSaved(draft.content);
  }, [draft, initial, fresh]);

  useEffect(() => {
    if (jobId === null || trackedId !== jobId || settledRef.current === jobId) return;
    if (!isTerminalKnowledgeJob(job.data?.status)) return;
    settledRef.current = jobId;
    setJobId(null);
    if (job.data?.status === 'succeeded') {
      toastSuccess('草稿已解析，可在版本列表发布');
      finishRef.current();
    } else {
      const reason = knowledgeJobErrorText(job.data?.error);
      setError(reason ? `草稿已保存，解析失败：${reason}` : '草稿已保存，但解析未完成，请重试');
    }
  }, [trackedId, job.data, jobId]);

  const submitLabel =
    phase === 'running'
      ? '解析中…'
      : phase === 'queued'
        ? '排队中…'
        : phase === 'checking'
          ? '查询中…'
          : phase === 'saving'
            ? '保存中…'
            : '保存草稿';

  return (
    <FormDialog
      title={`编辑正文 · ${title}`}
      isDirty={dirty}
      isSubmitting={pending}
      confirmDiscard={{ draft: '正文草稿会丢失。' }}
      onClose={onClose}
      onSubmit={
        draft
          ? () => {
              if (!canSave || initial === null) return;
              setError(null);
              if (content.trim() === '') return;
              save.mutate(
                { documentId, content, expectedVersionId: initial.versionId },
                {
                  onSuccess: (data) => {
                    setJobId(data.jobId);
                    setSaved(content);
                  },
                  onError: (reason) => setError(errorMessage(reason)),
                },
              );
            }
          : undefined
      }
      footer={
        !draft
          ? null
          : (controls) => (
              <div className="flex justify-end gap-2">
                <Button type="button" variant="outline" onClick={controls.close} disabled={pending}>
                  取消
                </Button>
                <Button
                  type="submit"
                  disabled={!canSave || content.trim() === ''}
                  aria-busy={pending}
                >
                  {submitLabel}
                </Button>
              </div>
            )
      }
    >
      {(controls) => {
        finishRef.current = controls.finish;
        return (
          <>
            {manual.isPending ? <LoadingState rows={4} /> : null}
            {manual.isError ? (
              <ErrorState error={manual.error} onRetry={() => void manual.refetch()} />
            ) : null}
            {draft ? (
              <>
                <p className="text-xs text-muted-foreground">
                  {draft.status === 'draft' ? '未发布草稿' : '已发布版本'}
                </p>
                <FormField
                  label="正文（Markdown）"
                  htmlFor="knowledge-manual-draft"
                  error={error}
                  className="gap-1.5"
                >
                  <SourceEditor
                    id="knowledge-manual-draft"
                    aria-label="正文（Markdown）"
                    aria-invalid={error !== null}
                    aria-describedby={error !== null ? 'knowledge-manual-draft-error' : undefined}
                    value={content}
                    onChange={setContent}
                    language="markdown"
                    disabled={!canSave}
                    className="min-h-56"
                  />
                </FormField>
              </>
            ) : null}
            {phase === 'job-error' ? (
              <ErrorState
                error={job.error}
                onRetry={() => void job.refetch()}
                title="草稿已保存，解析状态查询失败"
              />
            ) : null}
          </>
        );
      }}
    </FormDialog>
  );
}
