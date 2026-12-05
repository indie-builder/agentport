import type { Agent, AgentInput } from '@agentport/shared';
import { Link, useNavigate } from '@tanstack/react-router';
import { ChevronRight } from 'lucide-react';
import { type ComponentProps, type Ref, useRef, useState } from 'react';
import digitalTwinPortrait from '../../assets/agents/digital-twin.png';
import { DialogShell } from '../../components/dialog-shell.js';
import { FormDialog, FormField, SelectField, TextareaField } from '../../components/form-dialog.js';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../../components/motion-collapsible.js';
import {
  Autocomplete,
  AutocompleteContent,
  AutocompleteEmpty,
  AutocompleteInput,
  AutocompleteItem,
  AutocompleteItemText,
  AutocompleteList,
} from '../../components/ui/autocomplete.js';
import { Button } from '../../components/ui/button.js';
import { Dialog } from '../../components/ui/dialog.js';
import { Field, FieldLabel } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/select.js';
import { Textarea } from '../../components/ui/textarea.js';
import { ApiError } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { useCreateAgent, useDuplicateAgent, useTrialAgent } from '../../lib/queries.js';
import { slugFromName } from '../../lib/slug.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import {
  agentCreateFormSchema,
  draftFromInput,
  duplicateFormSchema,
  emptyInput,
  inputFromDraft,
  models,
  roleOptions,
} from './shared.js';

const VISIBILITY_OPTS = [
  { value: 'private', label: '私有' },
  { value: 'organization', label: '组织可见' },
];

export function ModelAutocomplete({
  id,
  value,
  onChange,
  onBlur,
  inputRef,
  disabled,
  invalid,
  className,
}: {
  id: string;
  value: string;
  onChange: (next: string) => void;
  onBlur?: () => void;
  inputRef?: Ref<HTMLInputElement>;
  disabled?: boolean;
  invalid?: boolean;
  className?: string;
}) {
  return (
    <Autocomplete
      disabled={Boolean(disabled)}
      value={value}
      onValueChange={onChange}
      openOnFocus
      filter={(item, query) => {
        const needle = query.trim().toLowerCase();
        return !needle || models.includes(query) || item.label.toLowerCase().includes(needle);
      }}
    >
      <AutocompleteInput
        ref={inputRef}
        id={id}
        onBlur={onBlur}
        aria-invalid={invalid}
        mono
        className={className}
      />
      <AutocompleteContent>
        <AutocompleteEmpty>无匹配预设，可直接保留输入</AutocompleteEmpty>
        <AutocompleteList>
          {models.map((m) => (
            <AutocompleteItem key={m} value={m}>
              <AutocompleteItemText mono />
            </AutocompleteItem>
          ))}
        </AutocompleteList>
      </AutocompleteContent>
    </Autocomplete>
  );
}

export function CreateAgentDialog({
  onClose,
  onCreated,
  finalFocus,
  initialRole = '通用助手',
}: {
  onClose: () => void;
  onCreated: (agent: Agent) => void;
  finalFocus: ComponentProps<typeof DialogShell>['finalFocus'];
  initialRole?: AgentInput['role'];
}) {
  const create = useCreateAgent();
  const [isTwin, setIsTwin] = useState(initialRole === '数字分身');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const createdRef = useRef<Agent | null>(null);
  const [defaults] = useState(() =>
    draftFromInput({
      ...emptyInput,
      role: initialRole,
      name: initialRole === '数字分身' ? '我的分身' : '',
    }),
  );

  return (
    <FormDialog
      title={isTwin ? '创建数字分身' : '新建专家'}
      description="连接器与运行限制可在创建后配置。"
      finalFocus={finalFocus}
      schema={agentCreateFormSchema}
      defaultValues={defaults}
      submitLabel="创建"
      pendingLabel="创建中…"
      draft="关闭后新专家的配置会丢失。"
      onClose={() => (createdRef.current ? onCreated(createdRef.current) : onClose())}
      onSubmit={async (draft) => {
        const input = inputFromDraft({
          ...draft,
          slug:
            draft.slug || slugFromName(draft.name) || `agent-${crypto.randomUUID().slice(0, 8)}`,
        });
        createdRef.current = await create.mutateAsync(input);
        toastSuccess('专家已创建');
      }}
    >
      {(form, { pending }) => {
        const showAdvanced =
          advancedOpen || Boolean(form.formState.errors.model || form.formState.errors.slug);
        return (
          <>
            <div className="grid gap-3 sm:grid-cols-2">
              <FormField
                control={form.control}
                name="name"
                label="名称"
                required
                disabled={pending}
                className={cn(
                  isTwin &&
                    'grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 sm:col-span-2',
                )}
              >
                {(field, { id, invalid, describedBy }) => (
                  <>
                    {isTwin && (
                      <img
                        src={digitalTwinPortrait}
                        alt=""
                        className="row-span-3 size-16 rounded-full object-cover"
                      />
                    )}
                    <Input
                      {...field}
                      id={id}
                      disabled={pending}
                      placeholder="客服助手"
                      aria-required="true"
                      aria-invalid={invalid}
                      aria-describedby={describedBy}
                    />
                  </>
                )}
              </FormField>
              <FormField control={form.control} name="role" label="角色" disabled={pending}>
                {(field, { id, invalid }) => (
                  <Select
                    disabled={pending}
                    value={field.value}
                    items={roleOptions}
                    onValueChange={(role) => {
                      if (role === null) return;
                      field.onChange(role);
                      setIsTwin(role === '数字分身');
                      if (role === '数字分身' && !form.getValues('name')) {
                        form.setValue('name', '我的分身', { shouldDirty: true });
                      }
                    }}
                  >
                    <SelectTrigger id={id} className="w-full min-w-0" aria-invalid={invalid}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {roleOptions.map((o) => (
                          <SelectItem key={o.value} value={o.value}>
                            {o.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                )}
              </FormField>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <SelectField
                control={form.control}
                name="visibility"
                label="可见范围"
                description="组织可见需发布后对其他成员开放。"
                options={VISIBILITY_OPTS}
                disabled={pending}
              />
              <FormField
                control={form.control}
                name="tags"
                label="标签"
                placeholder="客服、写作"
                description="用逗号分隔，最多 10 个。"
                disabled={pending}
              />
            </div>
            <TextareaField
              control={form.control}
              name="systemPrompt"
              label={isTwin ? '工作背景与表达方式' : '职责与工作方式'}
              rows={6}
              placeholder="描述这位专家的职责范围、回答风格与注意事项…"
              disabled={pending}
            />
            <Collapsible
              open={showAdvanced}
              onOpenChange={setAdvancedOpen}
              className="rounded-item border"
            >
              <CollapsibleTrigger
                type="button"
                className="flex w-full cursor-pointer items-center gap-1.5 rounded-item px-3 py-2.5 text-sm text-muted-foreground transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ChevronRight
                  className={cn(
                    'size-3.5 shrink-0 transition-transform',
                    showAdvanced && 'rotate-90',
                  )}
                  aria-hidden="true"
                />
                高级设置
              </CollapsibleTrigger>
              <CollapsibleContent keepMounted animated>
                <div className="flex flex-col gap-3 border-t p-3">
                  <FormField control={form.control} name="model" label="模型" disabled={pending}>
                    {(field, { id, invalid }) => (
                      <ModelAutocomplete
                        id={id}
                        value={field.value}
                        onChange={field.onChange}
                        onBlur={field.onBlur}
                        inputRef={field.ref}
                        disabled={pending}
                        invalid={invalid}
                      />
                    )}
                  </FormField>
                  <FormField
                    control={form.control}
                    name="slug"
                    label="标识（可选）"
                    placeholder="support-bot"
                    description="留空时由名称自动生成；仅支持小写字母、数字、- 和 _，创建后不可修改。"
                    mono
                    disabled={pending}
                  />
                </div>
              </CollapsibleContent>
            </Collapsible>
          </>
        );
      }}
    </FormDialog>
  );
}

export function DuplicateAgentDialog({
  agent,
  onClose,
  getReturnFocus,
}: {
  agent: Agent;
  onClose: () => void;
  getReturnFocus: () => HTMLElement | null;
}) {
  const navigate = useNavigate();
  const duplicate = useDuplicateAgent();
  const createdRef = useRef<Agent | null>(null);
  const [defaults] = useState(() => ({
    name: `${agent.name} 副本`.slice(0, 128),
    slug: `${agent.slug}-copy`.slice(0, 64),
  }));

  return (
    <FormDialog
      title="克隆专家"
      description="不包含子专家、记忆与历史记录。"
      finalFocus={getReturnFocus}
      schema={duplicateFormSchema}
      defaultValues={defaults}
      submitLabel="克隆"
      pendingLabel="克隆中…"
      draft="关闭后克隆信息会丢失。"
      onClose={() => {
        onClose();
        if (createdRef.current) {
          void navigate({ to: '/agents/$agentId', params: { agentId: createdRef.current.id } });
        }
      }}
      onSubmit={async (values, form) => {
        try {
          createdRef.current = await duplicate.mutateAsync({ id: agent.id, ...values });
          toastSuccess('已克隆专家');
        } catch (err) {
          if (
            err instanceof ApiError &&
            err.status === 409 &&
            err.code === 'CONFLICT' &&
            !err.retryable
          ) {
            form.setError('slug', { type: 'server', message: '该 slug 已被占用' });
          }
          throw err;
        }
      }}
    >
      {(form, { pending }) => (
        <>
          <FormField control={form.control} name="name" label="名称" required disabled={pending} />
          <FormField
            control={form.control}
            name="slug"
            label="标识"
            required
            mono
            disabled={pending}
          />
        </>
      )}
    </FormDialog>
  );
}

export function TrialAgentDialog({
  agentId,
  disabled,
  onClose,
}: {
  agentId: string;
  disabled: boolean;
  onClose: () => void;
}) {
  const trial = useTrialAgent();
  const [prompt, setPrompt] = useState('');
  const [result, setResult] = useState<{ runId: string; conversationId: string } | null>(null);
  const close = () => {
    if (!trial.isPending) onClose();
  };
  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogShell
        title="试跑当前草稿"
        description="试跑使用当前草稿（不含未保存的表单修改），不影响线上；记忆改动只以提案记录。"
        closeDisabled={trial.isPending}
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="outline" disabled={trial.isPending} onClick={close}>
              关闭
            </Button>
            <Button
              type="submit"
              form="agent-trial-form"
              disabled={trial.isPending || !prompt.trim()}
              aria-busy={trial.isPending}
            >
              {trial.isPending ? '启动中…' : '开始试跑'}
            </Button>
          </div>
        }
      >
        <form
          id="agent-trial-form"
          noValidate
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            const text = prompt.trim();
            if (!text || trial.isPending) return;
            trial.mutate(
              { id: agentId, prompt: text },
              {
                onSuccess: (r) => {
                  setResult(r);
                  toastSuccess('试跑已开始');
                },
                onError: toastError,
              },
            );
          }}
        >
          <Field className="gap-1.5" data-disabled={disabled || trial.isPending}>
            <FieldLabel htmlFor="agent-trial-prompt">输入</FieldLabel>
            <Textarea
              id="agent-trial-prompt"
              rows={5}
              value={prompt}
              maxLength={20_000}
              disabled={disabled || trial.isPending}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="例如：用一段话介绍你能帮团队完成什么"
            />
          </Field>
          {result && (
            <div className="flex flex-col gap-2 rounded-item bg-sunken px-3 py-2.5 text-sm">
              <p>试跑已开始，运行完成后可查看详细过程与产出。</p>
              <div className="flex flex-wrap gap-3">
                <Link
                  to="/runs/$runId"
                  params={{ runId: result.runId }}
                  className="text-fg underline underline-offset-4"
                >
                  查看运行
                </Link>
                <Link
                  to="/chat"
                  search={{ conversation: result.conversationId }}
                  className="text-fg underline underline-offset-4"
                >
                  打开会话
                </Link>
              </div>
            </div>
          )}
        </form>
      </DialogShell>
    </Dialog>
  );
}
