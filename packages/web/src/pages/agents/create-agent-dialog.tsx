import { type Agent, agentDuplicateInputSchema, type AgentInput } from '@agentport/shared';
import { Link, useNavigate } from '@tanstack/react-router';
import { ChevronRight, EllipsisVertical, type LucideIcon } from 'lucide-react';
import { type ComponentProps, type ReactElement, type Ref, useEffect, useRef, useState } from 'react';
import { type UseFormReturn, useWatch } from 'react-hook-form';

import digitalTwinPortrait from '../../assets/agents/digital-twin.png';
import { DialogShell } from '../../components/dialog-shell.js';
import { FormDialog, FormField, SelectField, TextareaField } from '../../components/form-dialog.js';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../components/motion-collapsible.js';
import * as Ac from '../../components/ui/autocomplete.js';
import { Button } from '../../components/ui/button.js';
import { Dialog } from '../../components/ui/dialog.js';
import * as Dm from '../../components/ui/dropdown-menu.js';
import { Field, FieldLabel } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { defined } from '../../components/ui/part-class.js';
import * as Sel from '../../components/ui/select.js';
import { Textarea } from '../../components/ui/textarea.js';
import { ApiError } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { guardedOpenChange, useDialogClose } from '../../lib/dialog-guard.js';
import { useCreateAgent, useDuplicateAgent, useTrialAgent } from '../../lib/queries.js';
import { slugFromName } from '../../lib/slug.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import * as Sh from './shared.js';

export type ActionMenuItem = {
  label: string;
  icon?: LucideIcon | undefined;
  danger?: boolean | undefined;
  disabled?: boolean | undefined;
  inset?: boolean | undefined;
  title?: string | undefined;
  confirm?: string | undefined;
  render?: ReactElement | undefined;
  onSelect?: (() => void | Promise<void>) | undefined;
};

export function ActionMenu(p: {
  items: readonly (ActionMenuItem | null | false | undefined)[];
  ariaLabel?: string;
  title?: string;
  disabled?: boolean;
  busy?: boolean;
  triggerRef?: Ref<HTMLButtonElement>;
  contentClassName?: string;
}) {
  const shown = p.items.filter((x): x is ActionMenuItem => Boolean(x));
  if (!shown.length) return null;
  return (
    <Dm.DropdownMenu>
      <Dm.DropdownMenuTrigger
        render={
          <Button
            ref={p.triggerRef}
            variant="ghost"
            size="icon"
            aria-label={p.ariaLabel ?? '更多操作'}
            {...defined({ title: p.title, disabled: p.disabled, 'aria-busy': p.busy })}
          >
            <EllipsisVertical aria-hidden="true" />
          </Button>
        }
      />
      <Dm.DropdownMenuContent align="end" sideOffset={4} {...defined({ className: p.contentClassName })}>
        <Dm.DropdownMenuGroup>
          {shown.map(({ icon: Icon, danger, onSelect, confirm, ...it }) => (
            <Dm.DropdownMenuItem
              key={it.label}
              {...defined({
                variant: danger ? ('destructive' as const) : undefined,
                disabled: it.disabled,
                inset: it.inset,
                title: it.title,
                render: it.render,
                onSelect: onSelect ? () => void onSelect() : undefined,
                'data-agent-confirm': confirm,
              })}
            >
              {Icon && <Icon className="size-4" aria-hidden="true" />}
              {it.label}
            </Dm.DropdownMenuItem>
          ))}
        </Dm.DropdownMenuGroup>
      </Dm.DropdownMenuContent>
    </Dm.DropdownMenu>
  );
}

type Opt = { value: string; label: string };
export function CompactSelect(p: {
  id?: string | undefined;
  value: string | null;
  options?: readonly Opt[] | undefined;
  groups?: readonly { label: string; options: readonly Opt[] }[] | undefined;
  onValueChange: (next: string, details: { cancel: () => void }) => void;
  disabled?: boolean | undefined;
  ariaLabel?: string | undefined;
  placeholder?: string | undefined;
  className?: string | undefined;
}) {
  const flat = p.options ?? p.groups?.flatMap((g) => g.options) ?? [];
  return (
    <Sel.Select
      value={p.value}
      disabled={Boolean(p.disabled)}
      items={[...flat]}
      onValueChange={(next, d) => (next === null ? d.cancel() : p.onValueChange(next, d))}
    >
      <Sel.SelectTrigger {...defined({ id: p.id, className: p.className, 'aria-label': p.ariaLabel })}>
        <Sel.SelectValue className="truncate" {...defined({ placeholder: p.placeholder })} />
      </Sel.SelectTrigger>
      <Sel.SelectContent>
        {(p.groups ?? [{ label: '', options: flat }]).map((g) => (
          <Sel.SelectGroup key={g.label}>
            {g.label && <Sel.SelectGroupLabel>{g.label}</Sel.SelectGroupLabel>}
            {g.options.map((o) => (
              <Sel.SelectItem key={o.value} value={o.value}>
                {o.label}
              </Sel.SelectItem>
            ))}
          </Sel.SelectGroup>
        ))}
      </Sel.SelectContent>
    </Sel.Select>
  );
}

export const ModelAutocomplete = (p: {
  id: string;
  value: string;
  onChange: (next: string) => void;
  onBlur?: () => void;
  inputRef?: Ref<HTMLInputElement>;
  disabled?: boolean;
  invalid?: boolean;
  className?: string;
}) => (
  <Ac.Autocomplete
    disabled={Boolean(p.disabled)}
    value={p.value}
    onValueChange={p.onChange}
    openOnFocus
    filter={(item, q) =>
      !q.trim() || Sh.models.includes(q) || item.label.toLowerCase().includes(q.trim().toLowerCase())
    }
  >
    <Ac.AutocompleteInput
      ref={p.inputRef}
      id={p.id}
      onBlur={p.onBlur}
      aria-invalid={p.invalid}
      mono
      className={p.className}
    />
    <Ac.AutocompleteContent>
      <Ac.AutocompleteEmpty>无匹配预设，可直接保留输入</Ac.AutocompleteEmpty>
      <Ac.AutocompleteList>
        {Sh.models.map((m) => (
          <Ac.AutocompleteItem key={m} value={m}>
            <Ac.AutocompleteItemText mono />
          </Ac.AutocompleteItem>
        ))}
      </Ac.AutocompleteList>
    </Ac.AutocompleteContent>
  </Ac.Autocomplete>
);

function CreateAgentFields(p: {
  form: UseFormReturn<Sh.AgentDraft, unknown, Sh.AgentDraft>;
  pending: boolean;
  onTwinChange: (twin: boolean) => void;
}) {
  const { form, pending, onTwinChange } = p;
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const role = useWatch({ control: form.control, name: 'role' });
  const isTwin = role === '数字分身';
  const prevRole = useRef(role);
  useEffect(() => {
    onTwinChange(isTwin);
    if (prevRole.current !== role && isTwin && !form.getValues('name'))
      form.setValue('name', '我的分身', { shouldDirty: true });
    prevRole.current = role;
  }, [role, isTwin, form, onTwinChange]);

  const showAdvanced = advancedOpen || Boolean(form.formState.errors.model || form.formState.errors.slug);
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        <FormField
          control={form.control}
          name="name"
          label="名称"
          required
          disabled={pending}
          className={cn(isTwin && 'grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 sm:col-span-2')}
        >
          {(field, { id, invalid, describedBy }) => (
            <>
              {isTwin && (
                <img src={digitalTwinPortrait} alt="" className="row-span-3 size-16 rounded-full object-cover" />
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
        <SelectField control={form.control} name="role" label="角色" options={Sh.roleOptions} disabled={pending} />
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <SelectField
          control={form.control}
          name="visibility"
          label="可见范围"
          description="组织可见需发布后对其他成员开放。"
          options={Sh.VISIBILITY_OPTS}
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
      <Collapsible open={showAdvanced} onOpenChange={setAdvancedOpen} className="rounded-item border">
        <CollapsibleTrigger
          type="button"
          className="flex w-full cursor-pointer items-center gap-1.5 rounded-item px-3 py-2.5 text-sm text-muted-foreground transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronRight
            className={cn('size-3.5 shrink-0 transition-transform', showAdvanced && 'rotate-90')}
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
}

export function CreateAgentDialog(p: {
  onClose: () => void;
  onCreated: (agent: Agent) => void;
  finalFocus: ComponentProps<typeof DialogShell>['finalFocus'];
  initialRole?: AgentInput['role'];
}) {
  const initialRole = p.initialRole ?? '通用助手';
  const create = useCreateAgent();
  const [isTwin, setIsTwin] = useState(initialRole === '数字分身');
  const createdRef = useRef<Agent | null>(null);
  const [defaults] = useState(() =>
    Sh.draftFromInput({ ...Sh.emptyInput, role: initialRole, name: initialRole === '数字分身' ? '我的分身' : '' }),
  );
  return (
    <FormDialog
      title={isTwin ? '创建数字分身' : '新建专家'}
      description="连接器与运行限制可在创建后配置。"
      finalFocus={p.finalFocus}
      schema={Sh.agentCreateFormSchema}
      defaultValues={defaults}
      submitLabel="创建"
      pendingLabel="创建中…"
      draft="关闭后新专家的配置会丢失。"
      onClose={() => (createdRef.current ? p.onCreated(createdRef.current) : p.onClose())}
      onSubmit={async (draft) => {
        createdRef.current = await create.mutateAsync(
          Sh.inputFromDraft({
            ...draft,
            slug: draft.slug || slugFromName(draft.name) || `agent-${crypto.randomUUID().slice(0, 8)}`,
          }),
        );
        toastSuccess('专家已创建');
      }}
    >
      {(form, { pending }) => <CreateAgentFields form={form} pending={pending} onTwinChange={setIsTwin} />}
    </FormDialog>
  );
}

export function DuplicateAgentDialog(p: {
  agent: Agent;
  onClose: () => void;
  getReturnFocus: () => HTMLElement | null;
}) {
  const navigate = useNavigate();
  const duplicate = useDuplicateAgent();
  const createdRef = useRef<Agent | null>(null);
  const [defaults] = useState(() => ({
    name: `${p.agent.name} 副本`.slice(0, 128),
    slug: `${p.agent.slug}-copy`.slice(0, 64),
  }));
  return (
    <FormDialog
      title="克隆专家"
      description="不包含子专家、记忆与历史记录。"
      finalFocus={p.getReturnFocus}
      schema={agentDuplicateInputSchema}
      defaultValues={defaults}
      submitLabel="克隆"
      pendingLabel="克隆中…"
      draft="关闭后克隆信息会丢失。"
      onClose={() => {
        p.onClose();
        if (createdRef.current) void navigate({ to: '/agents/$agentId', params: { agentId: createdRef.current.id } });
      }}
      onSubmit={async (values, form) => {
        try {
          createdRef.current = await duplicate.mutateAsync({ id: p.agent.id, ...values });
          toastSuccess('已克隆专家');
        } catch (err) {
          if (err instanceof ApiError && err.status === 409 && err.code === 'CONFLICT' && !err.retryable) {
            form.setError('slug', { type: 'server', message: '该 slug 已被占用' });
          }
          throw err;
        }
      }}
    >
      {(form, { pending }) => (
        <>
          <FormField control={form.control} name="name" label="名称" required disabled={pending} />
          <FormField control={form.control} name="slug" label="标识" required mono disabled={pending} />
        </>
      )}
    </FormDialog>
  );
}

export function TrialAgentDialog(p: { agentId: string; disabled: boolean; onClose: () => void }) {
  const dialog = useDialogClose(p.onClose);
  const trial = useTrialAgent();
  const [prompt, setPrompt] = useState('');
  const [result, setResult] = useState<{ runId: string; conversationId: string } | null>(null);
  return (
    <Dialog
      open={dialog.open}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
      onOpenChange={guardedOpenChange(trial.isPending, dialog.close)}
    >
      <DialogShell
        title="试跑当前草稿"
        description="试跑使用当前草稿（不含未保存的表单修改），不影响线上；记忆改动只以提案记录。"
        closeDisabled={trial.isPending}
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="outline" disabled={trial.isPending} onClick={dialog.close}>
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
              { id: p.agentId, prompt: text },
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
          <Field className="gap-1.5" data-disabled={p.disabled || trial.isPending}>
            <FieldLabel htmlFor="agent-trial-prompt">输入</FieldLabel>
            <Textarea
              id="agent-trial-prompt"
              rows={5}
              value={prompt}
              maxLength={20_000}
              disabled={p.disabled || trial.isPending}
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
