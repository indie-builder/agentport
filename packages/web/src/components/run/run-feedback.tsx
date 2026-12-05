import {
  type OutputFile,
  type RunFeedbackDecision,
  submitRunFeedbackSchema,
} from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { type ComponentProps, useState } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import { authenticated } from '../../lib/access.js';
import { formatDateTime, formatRelative, shortId } from '../../lib/format.js';
import {
  meQuery,
  useCreateEvalCaseFromRun,
  useRunFeedback,
  useSubmitRunFeedback,
} from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import type { DialogShell } from '../dialog-shell.js';
import { FilterSelect } from '../filter-select.js';
import { FormDialog, FormField, SelectField, TextareaField } from '../form-dialog.js';
import { ErrorState, LoadingState } from '../states.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { Field, FieldError, FieldLabel, FieldTitle } from '../ui/field.js';
import { defined } from '../ui/part-class.js';
import { Rating, RatingItem } from '../ui/rating.js';
import { Textarea } from '../ui/textarea.js';

const DECISION: Record<RunFeedbackDecision, string> = { accepted: '已采纳', rejected: '已退回' };
const JUDGES = [
  { value: 'contains', label: '包含匹配' },
  { value: 'llm', label: 'LLM 评判' },
];
const evalFromRunSchema = z.object({
  name: z.string().trim().min(1, '名称需要填写。').max(128, '名称不能超过 128 字。'),
  expectation: z
    .string()
    .trim()
    .min(1, '期望答案需要人工填写。')
    .max(5_000, '期望答案不能超过 5,000 字。'),
  judgeMode: z.enum(['contains', 'llm']),
  confirmed: z.boolean().refine((v) => v, { message: '请确认已人工核对期望答案。' }),
});

export function EvalFromRunDialog(p: {
  runId: string;
  conversationTitle: string;
  prompt: string;
  feedbackId?: string;
  finalFocus?: ComponentProps<typeof DialogShell>['finalFocus'];
  onClose: () => void;
}) {
  const create = useCreateEvalCaseFromRun();
  const defName = (p.conversationTitle.trim() || `运行 ${shortId(p.runId)}`).slice(0, 128);
  return (
    <FormDialog
      title="新建评估用例"
      description="输入取自本次运行；期望答案需要人工填写。"
      draft="这条评估用例的草稿会丢失。"
      submitLabel="创建"
      pendingLabel="创建中…"
      onClose={p.onClose}
      schema={evalFromRunSchema}
      defaultValues={{ name: defName, expectation: '', judgeMode: 'contains', confirmed: false }}
      {...defined({ finalFocus: p.finalFocus })}
      onSubmit={async (v) => {
        await create.mutateAsync({
          runId: p.runId,
          ...v,
          confirmed: true,
          ...defined({ feedbackId: p.feedbackId }),
        });
        toastSuccess('已创建评估用例');
      }}
    >
      {(form, { pending }) => {
        const c = form.control;
        const llm = form.watch('judgeMode') === 'llm';
        const cid = `eval-confirm-${p.runId}`;
        return (
          <>
            <FormField control={c} name="name" label="名称" required disabled={pending} />
            <Field>
              <FieldLabel>输入</FieldLabel>
              <Textarea
                variant="sunken"
                value={p.prompt}
                readOnly
                rows={3}
                aria-readonly="true"
                className="max-h-40 overflow-y-auto"
              />
            </Field>
            <SelectField
              control={c}
              name="judgeMode"
              label="判分方式"
              options={JUDGES}
              disabled={pending}
            />
            <TextareaField
              control={c}
              name="expectation"
              label={llm ? '评判标准' : '期望答案'}
              required
              rows={5}
              disabled={pending}
              placeholder={
                llm
                  ? 'LLM 判定通过的条件，例如：必须说明无法确认并拒绝编造'
                  : '输出中应出现的文本（不区分大小写）'
              }
            />
            <Controller
              control={c}
              name="confirmed"
              render={({ field, fieldState }) => (
                <Field
                  orientation="horizontal"
                  className="items-start gap-2"
                  data-invalid={Boolean(fieldState.error)}
                  data-disabled={pending}
                >
                  <Checkbox
                    id={cid}
                    checked={field.value}
                    disabled={pending}
                    aria-invalid={Boolean(fieldState.error)}
                    onCheckedChange={field.onChange}
                  />
                  <div className="flex min-w-0 flex-col gap-1">
                    <FieldLabel htmlFor={cid} variant="plain">
                      我已人工核对期望答案，不使用原回答作为正确答案
                    </FieldLabel>
                    <FieldError>{fieldState.error?.message}</FieldError>
                  </div>
                </Field>
              )}
            />
          </>
        );
      }}
    </FormDialog>
  );
}

function FeedbackDialog(p: {
  runId: string;
  decision: RunFeedbackDecision;
  messageId: string | null;
  files: OutputFile[];
  defaultOutputPath: string | null;
  onClose: () => void;
}) {
  const submit = useSubmitRunFeedback();
  const paths = p.files.map((f) => f.path);
  const targets = [
    { value: 'run', label: '整轮运行' },
    ...(p.messageId ? [{ value: 'message', label: '助手回复' }] : []),
    ...paths.map((path) => ({ value: `file:${path}`, label: `成果 ${path}` })),
  ];
  const [target, setTarget] = useState(() =>
    p.defaultOutputPath && paths.includes(p.defaultOutputPath)
      ? `file:${p.defaultOutputPath}`
      : paths.length === 1
        ? `file:${paths[0]}`
        : 'run',
  );
  const ok = p.decision === 'accepted';

  return (
    <FormDialog
      title={ok ? '采纳本次成果' : '退回本次成果'}
      draft="这条验收记录会丢失。"
      submitLabel={ok ? '采纳' : '退回'}
      pendingLabel="提交中…"
      onClose={p.onClose}
      schema={submitRunFeedbackSchema}
      defaultValues={{ decision: p.decision, rating: null, comment: '', reason: '' }}
      onSubmit={async (v) => {
        const anchor =
          target === 'message' && p.messageId
            ? { messageId: p.messageId }
            : target.startsWith('file:')
              ? { outputPath: target.slice(5) }
              : {};
        await submit.mutateAsync({ runId: p.runId, ...v, ...anchor });
        toastSuccess(ok ? '已采纳本次成果' : '已退回本次成果');
      }}
    >
      {(form, { pending }) => {
        const rating = form.watch('rating');
        const setRating = (n: number | null) => form.setValue('rating', n, { shouldDirty: true });
        return (
          <>
            <Field data-disabled={pending}>
              <FieldTitle>验收对象</FieldTitle>
              <FilterSelect
                value={target}
                onValueChange={setTarget}
                options={targets}
                label="验收对象"
                className="max-w-full"
              />
            </Field>
            <Field>
              <FieldTitle>评分</FieldTitle>
              <div className="flex flex-wrap items-center gap-1">
                <Rating
                  aria-label="评分"
                  value={rating ?? null}
                  deselectable
                  disabled={pending}
                  getValueLabel={(v) => `${v} 星`}
                  onValueChange={setRating}
                >
                  <RatingItem />
                </Rating>
                {rating != null && (
                  <Button
                    type="button"
                    variant="muted"
                    size="sm"
                    disabled={pending}
                    onClick={() => setRating(null)}
                  >
                    清除
                  </Button>
                )}
              </div>
            </Field>
            <TextareaField
              control={form.control}
              name="comment"
              label="评论"
              placeholder="可选，最多 2000 字"
              disabled={pending}
            />
            {!ok && (
              <TextareaField
                control={form.control}
                name="reason"
                label="退回原因"
                required
                placeholder="说明哪里没有达到要求"
                disabled={pending}
              />
            )}
          </>
        );
      }}
    </FormDialog>
  );
}

const META = 'min-w-0 text-2xs text-muted-foreground';
const BODY = 'min-w-0 whitespace-pre-wrap text-sm [overflow-wrap:anywhere]';

export function RunFeedbackPanel(p: {
  runId: string;
  conversationTitle: string;
  prompt: string;
  messageId: string | null;
  files: OutputFile[];
  defaultOutputPath?: string | null;
  canEvaluate: boolean;
  canWrite?: boolean;
}) {
  const feedback = useRunFeedback(p.runId);
  const me = useQuery(meQuery);
  const [decision, setDecision] = useState<RunFeedbackDecision | null>(null);
  const [evalId, setEvalId] = useState<string | null>(null);
  const uid = authenticated(me.data)?.user.businessId ?? null;
  const items = (feedback.data?.items ?? []).toSorted((a, b) =>
    b.createdAt.localeCompare(a.createdAt),
  );
  const latest = items[0];
  const myRej = items.find((i) => i.decision === 'rejected' && i.createdBy === uid);

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <StatusBadge
            tone={!latest ? 'outline' : latest.decision === 'accepted' ? 'success' : 'danger'}
          >
            {latest ? DECISION[latest.decision] : '尚未验收'}
          </StatusBadge>
          {latest && (
            <span className={META} title={formatDateTime(latest.createdAt)}>
              {latest.createdBy} · {formatRelative(latest.createdAt)}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {p.canEvaluate && p.prompt.trim() && myRej && myRej.evalCaseId === null && (
            <Button variant="outline" size="sm" onClick={() => setEvalId(myRej.id)}>
              转为评测用例
            </Button>
          )}
          {(p.canWrite ?? true) && (
            <>
              <Button variant="outline" size="sm" onClick={() => setDecision('rejected')}>
                退回
              </Button>
              <Button size="sm" onClick={() => setDecision('accepted')}>
                采纳
              </Button>
            </>
          )}
        </div>
      </div>

      {feedback.isPending ? (
        <LoadingState rows={2} />
      ) : feedback.isError ? (
        <ErrorState error={feedback.error} onRetry={() => void feedback.refetch()} />
      ) : items.length > 0 ? (
        <div className="flex min-w-0 flex-col gap-2">
          <h3 className="text-sm font-medium text-fg">验收记录</h3>
          <ol className="flex min-w-0 flex-col">
            {items.map((item) => (
              <li
                key={item.id}
                className="flex min-w-0 flex-col gap-1 border-b border-line py-3 last:border-b-0"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                  <StatusBadge tone={item.decision === 'accepted' ? 'success' : 'danger'}>
                    {DECISION[item.decision]}
                  </StatusBadge>
                  {item.rating !== null && (
                    <Rating
                      value={item.rating}
                      readOnly
                      gap="xs"
                      getValueLabel={(v, m) => `评分 ${v} 分，满分 ${m} 分`}
                    >
                      <RatingItem className="size-3 [&_svg:not([class*='size-'])]:size-3" />
                    </Rating>
                  )}
                  <span className={META}>
                    {item.outputPath !== null
                      ? `成果 ${item.outputPath}`
                      : item.messageId !== null
                        ? '助手回复'
                        : '整轮运行'}
                  </span>
                  <span className="font-mono text-2xs text-muted-foreground">{item.createdBy}</span>
                  <span
                    className="ml-auto shrink-0 text-2xs text-muted-foreground"
                    title={formatDateTime(item.createdAt)}
                  >
                    {formatRelative(item.createdAt)}
                  </span>
                </div>
                {item.comment && <p className={`${BODY} text-fg`}>{item.comment}</p>}
                {item.reason && (
                  <p className={`${BODY} text-muted-foreground`}>原因：{item.reason}</p>
                )}
              </li>
            ))}
          </ol>
        </div>
      ) : null}

      {decision && (
        <FeedbackDialog
          runId={p.runId}
          decision={decision}
          messageId={p.messageId}
          files={p.files}
          defaultOutputPath={p.defaultOutputPath ?? null}
          onClose={() => setDecision(null)}
        />
      )}
      {evalId && (
        <EvalFromRunDialog
          runId={p.runId}
          conversationTitle={p.conversationTitle}
          prompt={p.prompt}
          feedbackId={evalId}
          onClose={() => setEvalId(null)}
        />
      )}
    </div>
  );
}
