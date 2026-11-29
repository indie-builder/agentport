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
  SelectInput,
} from '../../components/form-fields.js';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../../components/motion-collapsible.js';
import { RequiredMark } from '../../components/required-mark.js';
import {
  Autocomplete,
  AutocompleteContent,
  AutocompleteEmpty,
  AutocompleteInput,
  AutocompleteItem,
  AutocompleteItemText,
  AutocompleteList,
} from '../../components/ui/autocomplete.js';
import { Field, FieldError, FieldGroup, FieldLabel } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { Textarea } from '../../components/ui/textarea.js';
import { ApiError } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { applyProblemToForm } from '../../lib/form.js';
import { useCreateAgent, useDuplicateAgent } from '../../lib/queries.js';
import { slugFromName } from '../../lib/slug.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import {
  agentCreateFormSchema,
  draftFromInput,
  duplicateFormSchema,
  emptyInput,
  inputFromDraft,
  models,
  roleOptions,
} from './shared.js';

const VISIBILITY_OPTIONS = [
  { value: 'private', label: '私有' },
  { value: 'organization', label: '组织可见' },
] as const;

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
  const visibilityField = useController({ control: rhf.control, name: 'visibility' }).field;
  const tagsField = useController({ control: rhf.control, name: 'tags' }).field;
  const modelField = useController({ control: rhf.control, name: 'model' }).field;
  const isTwin = roleField.value === '数字分身';
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const createdRef = useRef<Agent | null>(null);
  const controlsRef = useRef<FormDialogControls | null>(null);

  const submit = rhf.handleSubmit(
    (draft) => {
      if (create.isPending) return;
      const generatedSlug = slugFromName(draft.name);
      const input = inputFromDraft({
        ...draft,
        slug: draft.slug || generatedSlug || `agent-${crypto.randomUUID().slice(0, 8)}`,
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
    (invalid) => {
      if (invalid.model || invalid.slug) setAdvancedOpen(true);
    },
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
      onClose={() => {
        if (createdRef.current) onCreated(createdRef.current);
        else onClose();
      }}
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
                    if (role === '数字分身') {
                      rhf.setValue('name', rhf.getValues('name') || '我的分身', {
                        shouldDirty: true,
                      });
                    }
                  }}
                />
              </FormField>
            </FieldGroup>
            <FieldGroup className="grid gap-3 sm:grid-cols-2">
              <FormField
                label="可见范围"
                htmlFor="new-agent-visibility"
                disabled={create.isPending}
                description="组织可见需发布后对其他成员开放。"
                className="gap-1.5"
              >
                <SelectInput
                  id="new-agent-visibility"
                  disabled={create.isPending}
                  value={visibilityField.value}
                  options={VISIBILITY_OPTIONS}
                  onValueChange={(next) => {
                    if (next === 'private' || next === 'organization')
                      visibilityField.onChange(next);
                  }}
                />
              </FormField>
              <FormField
                label="标签"
                htmlFor="new-agent-tags"
                disabled={create.isPending}
                error={errors.tags?.message}
                description={errors.tags ? undefined : '用逗号分隔，最多 10 个。'}
                className="gap-1.5"
              >
                <Input
                  disabled={create.isPending}
                  id="new-agent-tags"
                  value={tagsField.value}
                  placeholder="客服、写作"
                  aria-invalid={Boolean(errors.tags)}
                  onChange={(event) => tagsField.onChange(event.target.value)}
                />
              </FormField>
            </FieldGroup>
            <FormField
              label={isTwin ? '工作背景与表达方式' : '职责与工作方式'}
              htmlFor="new-agent-prompt"
              disabled={create.isPending}
              className="gap-1.5"
            >
              <Textarea
                {...rhf.register('systemPrompt')}
                disabled={create.isPending}
                id="new-agent-prompt"
                rows={6}
                placeholder="描述这位专家的职责范围、回答风格与注意事项…"
                className="text-sm"
              />
            </FormField>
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
                  <FormField
                    label="模型"
                    htmlFor="new-agent-model"
                    disabled={create.isPending}
                    error={errors.model?.message}
                    className="gap-1.5"
                  >
                    <Autocomplete
                      disabled={create.isPending}
                      value={modelField.value}
                      onValueChange={(next) => modelField.onChange(next)}
                      openOnFocus
                      filter={(item, query) => {
                        const needle = query.trim().toLowerCase();
                        return (
                          !needle ||
                          models.includes(query) ||
                          item.label.toLowerCase().includes(needle)
                        );
                      }}
                    >
                      <AutocompleteInput
                        ref={modelField.ref}
                        id="new-agent-model"
                        onBlur={modelField.onBlur}
                        aria-invalid={Boolean(errors.model)}
                        mono
                      />
                      <AutocompleteContent>
                        <AutocompleteEmpty>无匹配预设，可直接保留输入</AutocompleteEmpty>
                        <AutocompleteList>
                          {models.map((model) => (
                            <AutocompleteItem key={model} value={model}>
                              <AutocompleteItemText mono />
                            </AutocompleteItem>
                          ))}
                        </AutocompleteList>
                      </AutocompleteContent>
                    </Autocomplete>
                  </FormField>
                  <FormField
                    label="标识（可选）"
                    htmlFor="new-agent-slug"
                    disabled={create.isPending}
                    error={errors.slug?.message}
                    description={
                      errors.slug
                        ? undefined
                        : '留空时由名称自动生成；仅支持小写字母、数字、- 和 _，创建后不可修改。'
                    }
                    className="gap-1.5"
                  >
                    <Input
                      {...rhf.register('slug')}
                      disabled={create.isPending}
                      id="new-agent-slug"
                      placeholder="support-bot"
                      className="font-mono"
                      aria-invalid={Boolean(errors.slug)}
                    />
                  </FormField>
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
  const errors = rhf.formState.errors;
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
      confirmDiscard={{
        draft: '离开后克隆信息会丢失。',
        closeDraft: '关闭后克隆信息会丢失。',
      }}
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
            <FormField
              label="名称"
              htmlFor="duplicate-agent-name"
              required
              disabled={duplicate.isPending}
              error={errors.name?.message}
              className="gap-1.5 sm:col-span-2"
            >
              <Input
                {...rhf.register('name')}
                disabled={duplicate.isPending}
                id="duplicate-agent-name"
                aria-required="true"
                aria-invalid={Boolean(errors.name)}
              />
            </FormField>
            <FormField
              label="标识"
              htmlFor="duplicate-agent-slug"
              required
              disabled={duplicate.isPending}
              error={errors.slug?.message}
              className="gap-1.5 sm:col-span-2"
            >
              <Input
                {...rhf.register('slug')}
                disabled={duplicate.isPending}
                id="duplicate-agent-slug"
                className="font-mono"
                aria-required="true"
                aria-invalid={Boolean(errors.slug)}
              />
            </FormField>
          </FieldGroup>
        );
      }}
    </FormDialog>
  );
}
