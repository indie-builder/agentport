import {
  type PublicQuestionResponse,
  type PublicRunQuestion,
  questionPhase,
  type RunQuestionStatus,
} from '@agentport/shared';
import { MessageCircleQuestion } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { errorMessage } from '../../lib/api.js';
import { useRespondToQuestion } from '../../lib/queries.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { Field, FieldGroup, FieldLabel } from '../ui/field.js';
import { Label } from '../ui/label.js';
import { RadioGroup, RadioGroupItem } from '../ui/radio-group.js';
import { Textarea } from '../ui/textarea.js';

const OTHER = '__other__';
const STATUS: Record<RunQuestionStatus, string> = {
  pending: '待回答',
  answered: '已回答',
  declined: '暂不回答',
  closed: '已关闭',
  expired: '已过期',
};
type Draft = { picked: string[]; otherOn: boolean; other: string };
const EMPTY: Draft = { picked: [], otherOn: false, other: '' };
type Responder = {
  mutate(input: { runId: string; requestId: string; response: PublicQuestionResponse }): void;
  isPending: boolean;
  isError: boolean;
  error: unknown;
};

export function RunQuestionCard(p: {
  question: PublicRunQuestion;
  live: boolean;
  respond?: Responder;
  readOnlyNote?: string;
}) {
  const fallback = useRespondToQuestion();
  const responder = p.respond ?? fallback;
  const baseId = useId();
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [now, setNow] = useState(() => Date.now());
  const q = p.question;
  const deadline = Date.parse(q.expiresAt);
  const expired =
    questionPhase({ status: q.status, expiresAt: new Date(deadline) }, new Date(now)) === 'expired';

  useEffect(() => {
    if (!Number.isFinite(deadline)) return;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const rem = deadline - Date.now();
      if (rem <= 0) return setNow(Date.now());
      timer = setTimeout(tick, Math.min(rem, 2_147_483_647));
    };
    tick();
    return () => clearTimeout(timer);
  }, [deadline]);

  const readOnly = !p.live || q.status !== 'pending' || expired;
  const heading =
    q.status === 'pending'
      ? expired
        ? '已失效'
        : p.live
          ? '需要你的回答'
          : STATUS.pending
      : STATUS[q.status];

  const answers: Record<string, string> = {};
  const choices: Record<string, string[]> = {};
  let complete = true;
  for (const [i, item] of q.questions.entries()) {
    const d = drafts[i] ?? EMPTY;
    const picked = item.options.filter((o) => d.picked.includes(o.value)).map((o) => o.value);
    const text = d.otherOn ? d.other.trim() : '';
    const ok = item.multiSelect
      ? picked.length > 0 || Boolean(text)
      : d.otherOn
        ? Boolean(text)
        : picked.length > 0;
    if (!ok) complete = false;
    else {
      if (text) answers[String(i)] = text;
      if (picked.length > 0 && (item.multiSelect || !d.otherOn)) choices[String(i)] = picked;
    }
  }

  const update = (i: number, next: Draft) => setDrafts((prev) => ({ ...prev, [i]: next }));
  const send = (response: PublicQuestionResponse) =>
    responder.mutate({ runId: q.runId, requestId: q.requestId, response });
  const busy = responder.isPending;

  return (
    <div
      data-hover="shadow"
      className="cds-card-surface flex flex-col gap-2.5 rounded-card bg-surface px-3 py-2.5"
    >
      <div className="flex items-center gap-1.5 text-xs font-medium text-fg">
        <MessageCircleQuestion
          className="size-3.5 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
        {heading}
      </div>
      {readOnly ? (
        <>
          <dl className="flex flex-col gap-2">
            {q.questions.map((item, i) => (
              <div key={item.question} className="flex flex-col gap-0.5">
                <dt className="text-sm text-fg [overflow-wrap:anywhere]">{item.question}</dt>
                {q.answers !== null && (
                  <dd className="whitespace-pre-wrap text-sm text-muted-foreground [overflow-wrap:anywhere]">
                    {q.answers[String(i)] ?? '—'}
                  </dd>
                )}
              </div>
            ))}
          </dl>
          {q.status === 'pending' && (
            <p className="text-xs text-muted-foreground">
              {expired
                ? '已超过回答时限，无法提交。'
                : (p.readOnlyNote ?? '请在发起该提问的会话中回答。')}
            </p>
          )}
        </>
      ) : (
        <>
          <FieldGroup className="gap-3">
            {q.questions.map((item, i) => {
              const d = drafts[i] ?? EMPTY;
              const gid = `${baseId}-${i}`;
              const allOpts = [
                ...item.options,
                { value: OTHER, label: '其他', description: undefined },
              ];
              const rows = allOpts.map((o) => {
                const id = `${gid}-${o.value}`;
                const isOther = o.value === OTHER;
                return (
                  <div key={o.value} className="flex items-start gap-2">
                    {item.multiSelect ? (
                      <Checkbox
                        id={id}
                        className="mt-0.5"
                        disabled={busy}
                        checked={isOther ? d.otherOn : d.picked.includes(o.value)}
                        onCheckedChange={(c) =>
                          update(
                            i,
                            isOther
                              ? { ...d, otherOn: c }
                              : {
                                  ...d,
                                  picked: c
                                    ? [...d.picked, o.value]
                                    : d.picked.filter((v) => v !== o.value),
                                },
                          )
                        }
                      />
                    ) : (
                      <RadioGroupItem id={id} value={o.value} disabled={busy} className="mt-0.5" />
                    )}
                    <div className="flex min-w-0 flex-col">
                      <Label htmlFor={id}>{o.label}</Label>
                      {o.description && (
                        <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                          {o.description}
                        </span>
                      )}
                    </div>
                  </div>
                );
              });
              return (
                <fieldset
                  key={item.question}
                  disabled={busy}
                  className="flex min-w-0 flex-col gap-1.5"
                >
                  <legend
                    id={`${gid}-l`}
                    className="text-sm font-medium text-fg [overflow-wrap:anywhere]"
                  >
                    {item.question}
                  </legend>
                  {item.multiSelect ? (
                    <div className="flex flex-col gap-1.5">{rows}</div>
                  ) : (
                    <RadioGroup
                      aria-labelledby={`${gid}-l`}
                      disabled={busy}
                      value={d.otherOn ? OTHER : (d.picked[0] ?? '')}
                      onValueChange={(v) =>
                        update(
                          i,
                          v === OTHER
                            ? { ...d, picked: [], otherOn: true }
                            : { picked: [v], otherOn: false, other: '' },
                        )
                      }
                    >
                      {rows}
                    </RadioGroup>
                  )}
                  {d.otherOn && (
                    <Field>
                      <FieldLabel htmlFor={`${gid}-other-in`}>其他答案</FieldLabel>
                      <Textarea
                        id={`${gid}-other-in`}
                        disabled={busy}
                        value={d.other}
                        onChange={(e) => update(i, { ...d, other: e.target.value })}
                      />
                    </Field>
                  )}
                </fieldset>
              );
            })}
          </FieldGroup>
          {responder.isError && (
            <p role="alert" className="text-xs text-danger [overflow-wrap:anywhere]">
              {errorMessage(responder.error)}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => send({ decline: true })}
            >
              暂不回答
            </Button>
            <Button
              size="sm"
              disabled={!complete || busy}
              aria-busy={busy}
              onClick={() =>
                complete &&
                send(Object.keys(choices).length > 0 ? { answers, choices } : { answers })
              }
            >
              {busy ? '提交中…' : '提交回答'}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
