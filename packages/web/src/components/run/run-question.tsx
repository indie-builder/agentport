import type {
  PublicQuestionResponse,
  PublicRunQuestion,
  RunQuestionStatus,
} from '@agentport/shared';
import { questionPhase } from '@agentport/shared';
import { MessageCircleQuestion } from 'lucide-react';
import { type ReactNode, useEffect, useId, useState } from 'react';
import { errorMessage } from '../../lib/api.js';
import { useRespondToQuestion } from '../../lib/queries.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { Field, FieldGroup, FieldLabel } from '../ui/field.js';
import { Label } from '../ui/label.js';
import { RadioGroup, RadioGroupItem } from '../ui/radio-group.js';
import { Textarea } from '../ui/textarea.js';

const OTHER = '__other__';
const statusLabel: Record<RunQuestionStatus, string> = {
  pending: '待回答',
  answered: '已回答',
  declined: '暂不回答',
  closed: '已关闭',
  expired: '已过期',
};

type PublicQuestion = PublicRunQuestion['questions'][number];
interface AnswerDraft {
  picked: string[];
  otherOn: boolean;
  other: string;
}
const EMPTY: AnswerDraft = { picked: [], otherOn: false, other: '' };

interface QuestionResponder {
  mutate(input: { runId: string; requestId: string; response: PublicQuestionResponse }): void;
  isPending: boolean;
  isError: boolean;
  error: unknown;
}

function answerOf(question: PublicQuestion, draft: AnswerDraft) {
  const choices = question.options
    .filter((o) => draft.picked.includes(o.value))
    .map((o) => o.value);
  const text = draft.otherOn ? draft.other.trim() : '';
  if (question.multiSelect) return choices.length > 0 || text ? { choices, text } : null;
  if (draft.otherOn) return text ? { choices: [], text } : null;
  return choices.length > 0 ? { choices, text: '' } : null;
}

const optionRow = (
  key: string,
  id: string,
  label: string,
  control: ReactNode,
  description?: string,
) => (
  <div
    key={key}
    className={description || key !== OTHER ? 'flex items-start gap-2' : 'flex items-center gap-2'}
  >
    {control}
    {description ? (
      <div className="flex min-w-0 flex-col">
        <Label htmlFor={id}>{label}</Label>
        <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
          {description}
        </span>
      </div>
    ) : (
      <Label htmlFor={id}>{label}</Label>
    )}
  </div>
);

export function RunQuestionCard({
  question,
  live,
  respond,
  readOnlyNote,
}: {
  question: PublicRunQuestion;
  live: boolean;
  respond?: QuestionResponder;
  readOnlyNote?: string;
}) {
  const fallback = useRespondToQuestion();
  const responder = respond ?? fallback;
  const baseId = useId();
  const [drafts, setDrafts] = useState<Record<string, AnswerDraft>>({});
  const [now, setNow] = useState(() => Date.now());
  const deadline = Date.parse(question.expiresAt);
  const expired =
    questionPhase({ status: question.status, expiresAt: new Date(deadline) }, new Date(now)) ===
    'expired';

  useEffect(() => {
    if (!Number.isFinite(deadline)) return;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return setNow(Date.now());
      // 超过 setTimeout 上限的期限分段等待，避免被浏览器当成 0 毫秒立即触发。
      timer = setTimeout(schedule, Math.min(remaining, 2_147_483_647));
    };
    schedule();
    return () => clearTimeout(timer);
  }, [deadline]);

  const draftFor = (index: number) => drafts[index] ?? EMPTY;
  const update = (index: number, next: AnswerDraft) =>
    setDrafts((prev) => ({ ...prev, [index]: next }));

  const answers: Record<string, string> = {};
  const choices: Record<string, string[]> = {};
  let complete = true;
  for (const [index, item] of question.questions.entries()) {
    const answer = answerOf(item, draftFor(index));
    if (answer === null) {
      complete = false;
      continue;
    }
    const key = String(index);
    if (answer.text) answers[key] = answer.text;
    if (answer.choices.length > 0) choices[key] = answer.choices;
  }
  const response: PublicQuestionResponse =
    Object.keys(choices).length > 0 ? { answers, choices } : { answers };

  const titleEl = (title: string) => (
    <div className="flex items-center gap-1.5 text-xs font-medium text-fg">
      <MessageCircleQuestion
        className="size-3.5 shrink-0 text-muted-foreground"
        aria-hidden="true"
      />
      {title}
    </div>
  );

  if (!live || question.status !== 'pending' || expired) {
    const pending = question.status === 'pending';
    const heading = pending
      ? expired
        ? '已失效'
        : statusLabel.pending
      : statusLabel[question.status];
    return (
      <div
        data-hover="shadow"
        className="cds-card-surface flex flex-col gap-2 rounded-card bg-surface px-3 py-2.5"
      >
        {titleEl(heading)}
        <dl className="flex flex-col gap-2">
          {question.questions.map((item, index) => (
            <div key={item.question} className="flex flex-col gap-0.5">
              <dt className="text-sm text-fg [overflow-wrap:anywhere]">{item.question}</dt>
              {question.answers === null ? null : (
                <dd className="whitespace-pre-wrap text-sm text-muted-foreground [overflow-wrap:anywhere]">
                  {question.answers[String(index)] ?? '—'}
                </dd>
              )}
            </div>
          ))}
        </dl>
        {pending ? (
          <p className="text-xs text-muted-foreground">
            {expired
              ? '已超过回答时限，无法提交。'
              : (readOnlyNote ?? '请在发起该提问的会话中回答。')}
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <div
      data-hover="shadow"
      className="cds-card-surface flex flex-col gap-3 rounded-card bg-surface px-3 py-2.5"
    >
      {titleEl('需要你的回答')}
      <FieldGroup className="gap-3">
        {question.questions.map((item, index) => {
          const draft = draftFor(index);
          const groupId = `${baseId}-${index}`;
          const legendId = `${groupId}-legend`;
          const otherId = `${groupId}-other`;
          const otherInputId = `${groupId}-other-input`;
          const allOptions = [
            ...item.options,
            { value: OTHER, label: '其他', description: undefined },
          ];
          return (
            <fieldset
              key={item.question}
              disabled={responder.isPending}
              className="flex min-w-0 flex-col gap-1.5"
            >
              <legend
                id={legendId}
                className="text-sm font-medium text-fg [overflow-wrap:anywhere]"
              >
                {item.question}
              </legend>
              {item.multiSelect ? (
                <div className="flex flex-col gap-1.5">
                  {allOptions.map((option) => {
                    const isOther = option.value === OTHER;
                    const id = isOther ? otherId : `${groupId}-${option.value}`;
                    return optionRow(
                      option.value,
                      id,
                      option.label,
                      <Checkbox
                        id={id}
                        className={isOther ? undefined : 'mt-0.5'}
                        disabled={responder.isPending}
                        checked={isOther ? draft.otherOn : draft.picked.includes(option.value)}
                        onCheckedChange={(checked) =>
                          update(
                            index,
                            isOther
                              ? { ...draft, otherOn: checked }
                              : {
                                  ...draft,
                                  picked: checked
                                    ? [...draft.picked, option.value]
                                    : draft.picked.filter((p) => p !== option.value),
                                },
                          )
                        }
                      />,
                      option.description,
                    );
                  })}
                </div>
              ) : (
                <RadioGroup
                  aria-labelledby={legendId}
                  disabled={responder.isPending}
                  value={draft.otherOn ? OTHER : (draft.picked[0] ?? '')}
                  onValueChange={(value) =>
                    update(
                      index,
                      value === OTHER
                        ? { ...draft, picked: [], otherOn: true }
                        : { picked: [value], otherOn: false, other: '' },
                    )
                  }
                >
                  {allOptions.map((option) => {
                    const isOther = option.value === OTHER;
                    const id = isOther ? otherId : `${groupId}-${option.value}`;
                    return optionRow(
                      option.value,
                      id,
                      option.label,
                      <RadioGroupItem
                        id={id}
                        value={option.value}
                        disabled={responder.isPending}
                        className={isOther ? undefined : 'mt-0.5'}
                      />,
                      option.description,
                    );
                  })}
                </RadioGroup>
              )}
              {draft.otherOn ? (
                <Field>
                  <FieldLabel htmlFor={otherInputId}>其他答案</FieldLabel>
                  <Textarea
                    id={otherInputId}
                    disabled={responder.isPending}
                    value={draft.other}
                    onChange={(event) => update(index, { ...draft, other: event.target.value })}
                  />
                </Field>
              ) : null}
            </fieldset>
          );
        })}
      </FieldGroup>
      {responder.isError ? (
        <p role="alert" className="text-xs text-danger [overflow-wrap:anywhere]">
          {errorMessage(responder.error)}
        </p>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={responder.isPending}
          onClick={() =>
            responder.mutate({
              runId: question.runId,
              requestId: question.requestId,
              response: { decline: true },
            })
          }
        >
          暂不回答
        </Button>
        <Button
          size="sm"
          disabled={!complete || responder.isPending}
          aria-busy={responder.isPending}
          onClick={() => {
            if (complete)
              responder.mutate({ runId: question.runId, requestId: question.requestId, response });
          }}
        >
          {responder.isPending ? '提交中…' : '提交回答'}
        </Button>
      </div>
    </div>
  );
}
