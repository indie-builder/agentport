import type { Agent, AgentInput } from '@agentport/shared';
import { useNavigate } from '@tanstack/react-router';
import { ChevronRight } from 'lucide-react';
import { type ComponentProps, useRef, useState } from 'react';
import { useController } from 'react-hook-form';
import digitalTwinPortrait from '../../assets/agents/digital-twin.png';
import type { DialogShell } from '../../components/dialog-shell.js';
import {
  FormDialog,
  type FormDialogControls,
  FormField,
  RhfInput,
  RhfSelect,
  RhfTextarea,
  SelectInput,
} from '../../components/form-fields.js';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../../components/motion-collapsible.js';
import { RequiredMark } from '../../components/required-mark.js';
import { Field, FieldError, FieldGroup, FieldLabel } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { ApiError } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { applyProblemToForm } from '../../lib/form.js';
import { useCreateAgent, useDuplicateAgent } from '../../lib/queries.js';
import { slugFromName } from '../../lib/slug.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { ModelAutocompleteField, VISIBILITY_OPTIONS } from './editor/form-sections.js';
import {
  agentCreateFormSchema,
  draftFromInput,
  duplicateFormSchema,
  emptyInput,
  inputFromDraft,
  roleOptions,
} from './shared.js';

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
  const rhf = useZodForm(agentCreateFormSchema, {
    defaultValues: draftFromInput({
      ...emptyInput,
      role: initialRole,
      name: initialRole === '数字分身' ? '我的分身' : '',
    }),
  });
  const errors = rhf.formState.errors;
  const roleField = useController({ control: rhf.control, name: 'role' }).field;
  const isTwin = roleField.value === '数字分身';
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const createdRef = useRef<Agent | null>(null);
  const controlsRef = useRef<FormDialogControls | null>(null);

  const submit = rhf.handleSubmit(
    (draft) => {
      if (create.isPending) return;
      const input = inputFromDraft({
        ...draft,
        slug: draft.slug || slugFromName(draft.name) || `agent-${crypto.randomUUID().slice(0, 8)}`,
      });
      create.mutate(input, {
        onSuccess: (agent) => {
          toastSuccess('专家已创建');
          createdRef.current = agent;
          controlsRef.current?.finish();
        },
        onError: (error) => {
          applyProblemToForm(rhf, error);
          toastError(error);
        },
      });
    },
    (invalid) => (invalid.model || invalid.slug) && setAdvancedOpen(true),
  );

  return (
    <FormDialog
      formId="create-agent-form"
      title={isTwin ? '创建数字分身' : '新建专家'}
      description="连接器与运行限制可在创建后配置。"
      finalFocus={finalFocus}
      isDirty={rhf.formState.isDirty && createdRef.current === null}
      isSubmitting={create.isPending}
      submitLabel="创建"
      submittingLabel="创建中…"
      confirmDiscard={{
        draft: '离开后新专家的配置会丢失。',
        closeDraft: '关闭后新专家的配置会丢失。',
      }}
      onClose={() => (createdRef.current ? onCreated(createdRef.current) : onClose())}
      onSubmit={submit}
      formClassName="gap-3"
    >
      {(controls) => {
        controlsRef.current = controls;
        return (
          <>
            <FieldGroup className="grid gap-3 sm:grid-cols-2">
              <Field
                data-disabled={create.isPending}
                className={cn(
                  'gap-1.5',
                  isTwin &&
                    'grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 sm:col-span-2',
                )}
                data-invalid={Boolean(errors.name)}
              >
                {isTwin ? (
                  <img
                    src={digitalTwinPortrait}
                    alt=""
                    className="row-span-3 size-16 rounded-full object-cover"
                  />
                ) : null}
                <FieldLabel htmlFor="new-agent-name">
                  名称
                  <RequiredMark />
                </FieldLabel>
                <Input
                  {...rhf.register('name')}
                  disabled={create.isPending}
                  id="new-agent-name"
                  aria-required="true"
                  aria-invalid={Boolean(errors.name)}
                  placeholder="客服助手"
                />
                <FieldError id="new-agent-name-error">{errors.name?.message}</FieldError>
              </Field>
              <FormField
                label="角色"
                htmlFor="new-agent-role"
                disabled={create.isPending}
                error={errors.role?.message}
                className="gap-1.5"
              >
                <SelectInput
                  id="new-agent-role"
                  disabled={create.isPending}
                  value={roleField.value}
                  options={roleOptions}
                  aria-invalid={Boolean(errors.role)}
                  onValueChange={(role) => {
                    roleField.onChange(role);
                    if (role === '数字分身')
                      rhf.setValue('name', rhf.getValues('name') || '我的分身', {
                        shouldDirty: true,
                      });
                  }}
                />
              </FormField>
            </FieldGroup>
            <FieldGroup className="grid gap-3 sm:grid-cols-2">
              <RhfSelect
                control={rhf.control}
                name="visibility"
                id="new-agent-visibility"
                label="可见范围"
                options={VISIBILITY_OPTIONS}
                description="组织可见需发布后对其他成员开放。"
                disabled={create.isPending}
                className="gap-1.5"
              />
              <RhfInput
                control={rhf.control}
                name="tags"
                id="new-agent-tags"
                label="标签"
                placeholder="客服、写作"
                description={errors.tags ? undefined : '用逗号分隔，最多 10 个。'}
                disabled={create.isPending}
                className="gap-1.5"
              />
            </FieldGroup>
            <RhfTextarea
              control={rhf.control}
              name="systemPrompt"
              id="new-agent-prompt"
              label={isTwin ? '工作背景与表达方式' : '职责与工作方式'}
              rows={6}
              placeholder="描述这位专家的职责范围、回答风格与注意事项…"
              inputClassName="text-sm"
              disabled={create.isPending}
              className="gap-1.5"
            />
            <Collapsible
              open={advancedOpen}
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
                    advancedOpen && 'rotate-90',
                  )}
                  aria-hidden="true"
                />
                高级设置
              </CollapsibleTrigger>
              <CollapsibleContent keepMounted animated>
                <div className="flex flex-col gap-3 border-t p-3">
                  <ModelAutocompleteField
                    control={rhf.control}
                    id="new-agent-model"
                    disabled={create.isPending}
                    className="gap-1.5"
                  />
                  <RhfInput
                    control={rhf.control}
                    name="slug"
                    id="new-agent-slug"
                    label="标识（可选）"
                    placeholder="support-bot"
                    inputClassName="font-mono"
                    description={
                      errors.slug
                        ? undefined
                        : '留空时由名称自动生成；仅支持小写字母、数字、- 和 _，创建后不可修改。'
                    }
                    disabled={create.isPending}
                    className="gap-1.5"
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
  const [initial] = useState(() => ({
    name: `${agent.name} 副本`.slice(0, 128),
    slug: `${agent.slug}-copy`.slice(0, 64),
  }));
  const rhf = useZodForm(duplicateFormSchema, { defaultValues: initial });
  const createdRef = useRef<Agent | null>(null);
  const controlsRef = useRef<FormDialogControls | null>(null);

  const submit = rhf.handleSubmit((values) => {
    if (duplicate.isPending) return;
    duplicate.mutate(
      { id: agent.id, ...values },
      {
        onSuccess: (createdAgent) => {
          toastSuccess('已克隆专家');
          createdRef.current = createdAgent;
          controlsRef.current?.finish();
        },
        onError: (error) => {
          applyProblemToForm(rhf, error);
          if (
            error instanceof ApiError &&
            error.status === 409 &&
            error.code === 'CONFLICT' &&
            !error.retryable
          ) {
            rhf.setError('slug', { type: 'server', message: '该 slug 已被占用' });
            return;
          }
          toastError(error);
        },
      },
    );
  });

  return (
    <FormDialog
      formId="duplicate-agent-form"
      title="克隆专家"
      description="不包含子专家、记忆与历史记录。"
      finalFocus={getReturnFocus}
      isDirty={rhf.formState.isDirty && createdRef.current === null}
      isSubmitting={duplicate.isPending}
      submitLabel="克隆"
      submittingLabel="克隆中…"
      confirmDiscard={{ draft: '离开后克隆信息会丢失。', closeDraft: '关闭后克隆信息会丢失。' }}
      onClose={() => {
        const created = createdRef.current;
        onClose();
        if (created) void navigate({ to: '/agents/$agentId', params: { agentId: created.id } });
      }}
      onSubmit={submit}
      formClassName="gap-3"
    >
      {(controls) => {
        controlsRef.current = controls;
        return (
          <FieldGroup className="grid gap-3 sm:grid-cols-2">
            <RhfInput
              control={rhf.control}
              name="name"
              id="duplicate-agent-name"
              label="名称"
              required
              disabled={duplicate.isPending}
              className="gap-1.5 sm:col-span-2"
            />
            <RhfInput
              control={rhf.control}
              name="slug"
              id="duplicate-agent-slug"
              label="标识"
              required
              inputClassName="font-mono"
              disabled={duplicate.isPending}
              className="gap-1.5 sm:col-span-2"
            />
          </FieldGroup>
        );
      }}
    </FormDialog>
  );
}
