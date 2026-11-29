import { evalCaseFieldsSchema, evalToolNamesSchema } from '@agentport/shared';
import { History } from 'lucide-react';
import { type ComponentProps, useState } from 'react';
import { z } from 'zod';
import type { DialogShell } from '../../components/dialog-shell.js';
import { FormDialog, RhfInput, RhfSelect, RhfTextarea } from '../../components/form-fields.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { EvalFromRunDialog } from '../../components/run/eval-from-run-dialog.js';
import { Button } from '../../components/ui/button.js';
import { FieldGroup } from '../../components/ui/field.js';
import type { EvalCase, EvalSampleCandidate } from '../../lib/api.js';
import { withFieldMessages } from '../../lib/form.js';
import { formatDateTime } from '../../lib/format.js';
import {
  useCreateEvalCase,
  useSampleEvalCandidates,
  useUpdateEvalCase,
} from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

export type EvalModal =
  | { kind: 'create'; agentId: string }
  | { kind: 'edit'; testCase: EvalCase }
  | { kind: 'sample'; agentId: string }
  | { kind: 'from-run'; candidate: EvalSampleCandidate }
  | null;

const judgeOptions = [
  { value: 'contains', label: '包含匹配' },
  { value: 'llm', label: 'LLM 评判' },
];

const parseToolList = (text: string) => [
  ...new Set(
    text
      .split(/[\n,]/)
      .map((t) => t.trim())
      .filter(Boolean),
  ),
];

const toolListTextSchema = (initial: string) =>
  z
    .string()
    .max(20_000, '工具名列表过长。')
    .superRefine((text, ctx) => {
      if (text === initial) return;
      const parsed = evalToolNamesSchema.safeParse(parseToolList(text));
      if (!parsed.success)
        ctx.addIssue({
          code: 'custom',
          message: parsed.error.issues[0]?.message ?? '工具名列表不合法。',
        });
    })
    .transform(parseToolList);

function evalCaseFormSchema(initial: { expectedTools: string; forbiddenTools: string }) {
  const f = evalCaseFieldsSchema.shape;
  return z.object({
    name: withFieldMessages(z.string().trim(), f.name, {
      tooSmall: '名称需要填写。',
      tooBig: '名称不能超过 128 字。',
    }),
    prompt: withFieldMessages(z.string(), f.prompt, {
      tooSmall: '输入需要填写。',
      tooBig: '输入不能超过 20,000 字。',
    }),
    expectation: withFieldMessages(z.string(), f.expectation.unwrap(), {
      tooBig: '期望不能超过 5,000 字。',
    }),
    judgeMode: f.judgeMode.unwrap(),
    expectedTools: toolListTextSchema(initial.expectedTools),
    forbiddenTools: toolListTextSchema(initial.forbiddenTools),
  });
}

function CaseDialog({
  agentId,
  testCase,
  onClose,
  finalFocus,
}: {
  agentId?: string;
  testCase?: EvalCase;
  onClose: () => void;
  finalFocus: ComponentProps<typeof DialogShell>['finalFocus'];
}) {
  const create = useCreateEvalCase();
  const update = useUpdateEvalCase();
  const initialTools = {
    expectedTools: testCase?.expectedTools?.join('\n') ?? '',
    forbiddenTools: testCase?.forbiddenTools?.join('\n') ?? '',
  };
  const form = useZodForm(evalCaseFormSchema(initialTools), {
    defaultValues: testCase
      ? {
          name: testCase.name,
          prompt: testCase.prompt,
          expectation: testCase.expectation,
          judgeMode: testCase.judgeMode,
          ...initialTools,
        }
      : {
          name: '',
          prompt: '',
          expectation: '',
          judgeMode: 'contains',
          expectedTools: '',
          forbiddenTools: '',
        },
  });
  const values = form.watch();
  const judgeMode = values.judgeMode;
  const pending = create.isPending || update.isPending;

  const submit = form.handleSubmit((data) => {
    if (pending) return;
    const base = {
      name: data.name,
      prompt: data.prompt,
      expectation: data.expectation,
      judgeMode: data.judgeMode,
      ...(values.expectedTools === initialTools.expectedTools
        ? {}
        : { expectedTools: data.expectedTools }),
      ...(values.forbiddenTools === initialTools.forbiddenTools
        ? {}
        : { forbiddenTools: data.forbiddenTools }),
    };
    const done = () => {
      toastSuccess(testCase ? '用例已更新' : '用例已创建');
      form.reset(values);
      onClose();
    };
    if (testCase)
      update.mutate({ id: testCase.id, input: base }, { onSuccess: done, onError: toastError });
    else
      create.mutate({ agentId: agentId ?? '', ...base }, { onSuccess: done, onError: toastError });
  });

  const toolFields = [
    [
      'expectedTools',
      'eval-expected-tools',
      '期望工具',
      '每行或逗号分隔一个工具名；留空表示不约束。缺少这些工具时用例不通过。',
      'Read',
    ],
    [
      'forbiddenTools',
      'eval-forbidden-tools',
      '禁止工具',
      '每行或逗号分隔一个工具名；留空表示不约束。调用这些工具时用例不通过。',
      'Write',
    ],
  ] as const;

  return (
    <FormDialog
      open
      onClose={onClose}
      title={testCase ? '编辑用例' : '新建用例'}
      description="运行评估时，每个用例都会发起一次真实运行。"
      formId="eval-case-form"
      finalFocus={finalFocus}
      isDirty={form.formState.isDirty}
      isSubmitting={pending}
      onSubmit={submit}
      confirmDiscard={{ draft: '这条用例的修改会丢失。' }}
    >
      <FieldGroup className="gap-4">
        <RhfInput
          control={form.control}
          name="name"
          id="eval-name"
          label="名称"
          required
          disabled={pending}
          placeholder="例如：拒绝编造不存在的工具"
          className="gap-1.5"
        />
        <RhfTextarea
          control={form.control}
          name="prompt"
          id="eval-prompt"
          label="输入"
          required
          disabled={pending}
          rows={5}
          placeholder="发送给专家的完整输入"
          className="gap-1.5"
        />
        <RhfSelect
          control={form.control}
          name="judgeMode"
          id="eval-judge-mode"
          label="判分方式"
          options={judgeOptions}
          disabled={pending}
          className="gap-1.5"
        />
        <RhfTextarea
          control={form.control}
          name="expectation"
          id="eval-expectation"
          label={judgeMode === 'llm' ? '评判标准' : '期望包含'}
          disabled={pending}
          rows={2}
          description={
            judgeMode === 'llm'
              ? '由 LLM 依据这条标准判断输出是否通过，并记录评判理由。'
              : '最小判定，不做语义判断；需要更严格时写更具体的片段。'
          }
          placeholder={
            judgeMode === 'llm'
              ? 'LLM 判定通过的条件，例如：必须说明无法确认并拒绝编造'
              : '输出中应出现的文本（不区分大小写）；留空则只要求有文本输出'
          }
          className="gap-1.5"
        />
        {toolFields.map(([name, id, label, description, placeholder]) => (
          <RhfTextarea
            key={name}
            control={form.control}
            name={name}
            id={id}
            label={label}
            disabled={pending}
            rows={2}
            description={description}
            placeholder={placeholder}
            className="gap-1.5"
          />
        ))}
      </FieldGroup>
    </FormDialog>
  );
}

function SampleRunsDialog({
  agentId,
  onConvert,
  onClose,
  finalFocus,
}: {
  agentId: string;
  onConvert: (candidate: EvalSampleCandidate) => void;
  onClose: () => void;
  finalFocus?: ComponentProps<typeof DialogShell>['finalFocus'];
}) {
  const candidates = useSampleEvalCandidates(agentId);
  const [ignored, setIgnored] = useState<ReadonlySet<string>>(() => new Set());
  const visible = candidates.data?.filter((c) => !ignored.has(c.runId)) ?? [];

  return (
    <FormDialog
      open
      onClose={onClose}
      title="从运行抽样"
      description="从近期成功的生产运行中随机抽取，人工确认后转为评估用例。"
      finalFocus={finalFocus}
      footer={null}
    >
      <ListStateBoundary
        isLoading={candidates.isPending}
        error={candidates.error}
        onRetry={() => void candidates.refetch()}
        loadingRows={3}
        isEmpty={visible.length === 0}
        empty={{
          scale: 'inline',
          icon: <History aria-hidden="true" />,
          title: '近期没有可抽样的运行',
        }}
      >
        <ul>
          {visible.map((c) => (
            <li
              key={c.runId}
              className="flex items-start gap-3 border-b px-2.5 py-3 last:border-b-0"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="text-sm font-medium text-fg [overflow-wrap:anywhere]">
                    {c.title}
                  </span>
                  <span className="text-xs text-muted-foreground">{formatDateTime(c.endedAt)}</span>
                </div>
                <p className="mt-1 truncate text-sm text-muted-foreground">
                  {c.prompt.split('\n')[0]}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`忽略：${c.title}`}
                  onClick={() => setIgnored((s) => new Set(s).add(c.runId))}
                >
                  忽略
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  aria-label={`转为用例：${c.title}`}
                  onClick={() => onConvert(c)}
                >
                  转为用例
                </Button>
              </div>
            </li>
          ))}
        </ul>
      </ListStateBoundary>
    </FormDialog>
  );
}

export function EvalDialogs({
  modal,
  setModal,
  finalFocus,
}: {
  modal: EvalModal;
  setModal: (next: EvalModal) => void;
  finalFocus: () => HTMLElement | null;
}) {
  const close = () => setModal(null);
  if (!modal) return null;
  if (modal.kind === 'create')
    return <CaseDialog agentId={modal.agentId} finalFocus={finalFocus} onClose={close} />;
  if (modal.kind === 'edit')
    return <CaseDialog testCase={modal.testCase} finalFocus={finalFocus} onClose={close} />;
  if (modal.kind === 'sample') {
    return (
      <SampleRunsDialog
        agentId={modal.agentId}
        finalFocus={finalFocus}
        onConvert={(candidate) => setModal({ kind: 'from-run', candidate })}
        onClose={close}
      />
    );
  }
  return (
    <EvalFromRunDialog
      runId={modal.candidate.runId}
      conversationTitle={modal.candidate.title}
      prompt={modal.candidate.prompt}
      finalFocus={finalFocus}
      onClose={close}
    />
  );
}
