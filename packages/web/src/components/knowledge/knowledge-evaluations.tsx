import { knowledgeTargetSchema } from '@agentport/shared';
import { useState } from 'react';
import { z } from 'zod';
import { errorMessage } from '../../lib/api.js';
import { downloadJson } from '../../lib/browser-files.js';
import { useEvaluateKnowledgeRetrieval } from '../../lib/queries.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { RhfNumber, RhfSwitch, RhfTextarea } from '../form-fields.js';
import { Button } from '../ui/button.js';
import { FieldError, FieldGroup } from '../ui/field.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';
import { splitLines } from './knowledge-shared.js';

const parseTargets = (raw: string) =>
  splitLines(raw).map((v) => {
    const colon = v.indexOf(':');
    return colon <= 0 ? { kind: '', id: v } : { kind: v.slice(0, colon), id: v.slice(colon + 1) };
  });

const targetsSchema = z
  .array(knowledgeTargetSchema.extend({ id: z.string().min(1) }))
  .min(1)
  .max(50);
const chunkIdsSchema = z.array(z.string().min(1)).max(100);
const limitMsg = '检索条数 K 需为 1–50 的整数';

const evaluationFormSchema = z.object({
  query: z.string().trim().min(1, '请填写查询内容').max(500, '查询不能超过 500 字'),
  targets: z
    .string()
    .superRefine((raw, ctx) => {
      if (!targetsSchema.safeParse(parseTargets(raw)).success)
        ctx.addIssue({
          code: 'custom',
          message: '请填写 1–50 个有效目标（document:ID、faq:ID 或 wiki:ID）',
        });
    })
    .transform((raw) => targetsSchema.parse(parseTargets(raw))),
  chunks: z
    .string()
    .superRefine((raw, ctx) => {
      if (!chunkIdsSchema.safeParse(splitLines(raw)).success)
        ctx.addIssue({ code: 'custom', message: '最多填写 100 个分块 ID' });
    })
    .transform((raw) => chunkIdsSchema.parse(splitLines(raw))),
  limit: z
    .number()
    .int(limitMsg)
    .min(1, limitMsg)
    .max(50, limitMsg)
    .nullable()
    .refine((v): v is number => v !== null, limitMsg),
  rerank: z.boolean(),
});

const percent = (v: number | null) => (v === null ? '—' : `${(v * 100).toFixed(1)}%`);
const evalHeads = ['查询', '命中', 'Recall@K', 'MRR', '分块 Recall@K', '耗时', '警告'] as const;

export function KnowledgeEvaluations({
  baseId,
  canExecute,
}: {
  baseId: string;
  canExecute: boolean;
}) {
  const evaluation = useEvaluateKnowledgeRetrieval(baseId);
  const [formError, setFormError] = useState<string | null>(null);
  const { handleSubmit, control } = useZodForm(evaluationFormSchema, {
    defaultValues: { query: '', targets: '', chunks: '', limit: 10, rerank: true },
  });
  const pending = evaluation.isPending;
  const report = evaluation.data;
  const fp = { control, disabled: pending, className: 'gap-1.5' };

  const submit = handleSubmit((v) => {
    if (!canExecute || pending || v.limit === null) return;
    setFormError(null);
    evaluation.mutate(
      {
        cases: [
          {
            q: v.query,
            expectedTargets: v.targets,
            ...(v.chunks.length ? { expectedChunkIds: v.chunks } : {}),
          },
        ],
        limit: v.limit,
        rerank: v.rerank,
      },
      { onError: (reason) => setFormError(errorMessage(reason)) },
    );
  });

  const summaryRow = report
    ? [
        '总体',
        '—',
        percent(report.recallAtK),
        report.mrr.toFixed(3),
        percent(report.chunkRecallAtK),
        '—',
        '—',
      ]
    : [];

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <form
        noValidate
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (canExecute) void submit();
        }}
      >
        <FieldGroup className="grid grid-cols-2 gap-5">
          <RhfTextarea {...fp} name="query" id="knowledge-evaluation-query" label="查询" />
          <RhfTextarea
            {...fp}
            name="targets"
            id="knowledge-evaluation-targets"
            label="期望目标"
            description="每行一个 document:ID、faq:ID 或 wiki:ID。"
          />
          <RhfTextarea
            {...fp}
            name="chunks"
            id="knowledge-evaluation-chunks"
            label="期望分块 ID（可选）"
          />
          <div className="flex flex-col items-start gap-4">
            <RhfNumber
              {...fp}
              name="limit"
              id="knowledge-evaluation-limit"
              label="检索条数 K"
              step={1}
              inputMode="numeric"
              inputClassName="w-32 max-w-32"
            />
            <RhfSwitch
              control={control}
              name="rerank"
              id="knowledge-evaluation-rerank"
              label="重排"
              disabled={pending}
              className="gap-2"
            />
          </div>
        </FieldGroup>
        <FieldError id="knowledge-evaluation-error" role="alert">
          {formError}
        </FieldError>
        <div className="flex justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            disabled={!report || pending}
            onClick={() => report && downloadJson(report, `retrieval-evaluation-${baseId}.json`)}
          >
            下载结果
          </Button>
          {canExecute ? (
            <Button type="submit" disabled={pending} aria-busy={pending}>
              {pending ? '评估中…' : '运行评估'}
            </Button>
          ) : null}
        </div>
      </form>
      {report ? (
        <Table aria-label="检索评估结果">
          <TableHeader>
            <TableRow>
              {evalHeads.map((h, i) => (
                <TableHead key={h} className={i >= 2 && i <= 5 ? 'text-right' : undefined}>
                  {h}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {[
              ...report.results.map((r) => [
                r.q,
                r.hit ? '命中' : '未命中',
                percent(r.recallAtK),
                r.reciprocalRank.toFixed(3),
                percent(r.chunkRecallAtK),
                `${r.elapsedMs} ms`,
                `${r.degraded ? '检索降级 ' : ''}${r.warnings.map((w) => w.message).join('；') || '—'}`,
              ]),
              summaryRow,
            ].map((cells, rowIdx) => (
              <TableRow
                key={rowIdx === report.results.length ? '__total__' : `${cells[0]}-${rowIdx}`}
                hover="none"
              >
                {cells.map((cell, i) => (
                  <TableCell
                    key={evalHeads[i]}
                    className={i >= 2 && i <= 5 ? 'text-right font-mono tabular-nums' : undefined}
                  >
                    {cell}
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : null}
    </div>
  );
}
