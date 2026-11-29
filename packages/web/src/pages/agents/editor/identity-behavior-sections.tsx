import { type AgentInput, effortSchema } from '@agentport/shared';
import type { ReactNode } from 'react';
import { type UseFormReturn, useController, useWatch } from 'react-hook-form';
import { FormField, SelectInput } from '../../../components/form-fields.js';
import {
  Autocomplete,
  AutocompleteContent,
  AutocompleteEmpty,
  AutocompleteInput,
  AutocompleteItem,
  AutocompleteItemText,
  AutocompleteList,
} from '../../../components/ui/autocomplete.js';
import {
  Field,
  FieldContent,
  FieldError,
  FieldGroup,
  FieldLabel,
} from '../../../components/ui/field.js';
import { Input } from '../../../components/ui/input.js';
import { Textarea } from '../../../components/ui/textarea.js';
import { DraftPreview } from '../draft-preview.js';
import { type AgentDraft, models, roleOptions, type SectionId } from '../shared.js';
import type { AgentCatalogs } from './use-agent-catalogs.js';

const VISIBILITY_OPTIONS = [
  { value: 'private', label: '私有' },
  { value: 'organization', label: '组织可见' },
] as const;

const EFFORT_OPTIONS = [
  { value: '', label: '默认' },
  ...effortSchema.options.map((value) => ({ value, label: value })),
];

export function EditorSection({
  id,
  title,
  children,
}: {
  id: SectionId;
  title: string;
  children: ReactNode;
}) {
  const headingId = `agent-${id}-heading`;
  return (
    <section id={`agent-${id}`} aria-labelledby={headingId} className="scroll-mt-24">
      <h2 id={headingId} className="text-md font-semibold tracking-heading text-fg">
        {title}
      </h2>
      <div className="mt-4 flex flex-col gap-4">{children}</div>
    </section>
  );
}

export function IdentitySection({
  agentSlug,
  rhf,
  disabled,
}: {
  agentSlug: string;
  rhf: UseFormReturn<AgentDraft, unknown, AgentDraft>;
  disabled: boolean;
}) {
  const errors = rhf.formState.errors;
  const roleField = useController({ control: rhf.control, name: 'role' }).field;
  const visibilityField = useController({ control: rhf.control, name: 'visibility' }).field;
  const tagsField = useController({ control: rhf.control, name: 'tags' }).field;

  const resolvedRoleOptions = roleOptions.some((option) => option.value === roleField.value)
    ? roleOptions
    : [{ value: roleField.value, label: roleField.value, disabled: true }, ...roleOptions];

  return (
    <EditorSection id="identity" title="身份">
      <FieldGroup className="grid gap-5 sm:grid-cols-2">
        <FormField
          label="名称"
          htmlFor="agent-name"
          required
          disabled={disabled}
          error={errors.name?.message}
          className="gap-1.5"
        >
          <Input
            {...rhf.register('name')}
            disabled={disabled}
            id="agent-name"
            aria-required="true"
            aria-invalid={Boolean(errors.name)}
          />
        </FormField>
        <FormField
          label="角色"
          htmlFor="agent-role"
          disabled={disabled}
          error={errors.role?.message}
          className="gap-1.5"
        >
          <SelectInput
            id="agent-role"
            disabled={disabled}
            value={roleField.value}
            options={resolvedRoleOptions}
            aria-invalid={Boolean(errors.role)}
            onValueChange={roleField.onChange}
          />
        </FormField>
        <FormField
          label="描述"
          htmlFor="agent-desc"
          disabled={disabled}
          error={errors.description?.message}
          className="gap-1.5 sm:col-span-2"
        >
          <Input
            {...rhf.register('description')}
            disabled={disabled}
            id="agent-desc"
            aria-invalid={Boolean(errors.description)}
            placeholder="一句话说明它擅长什么"
          />
        </FormField>
        <FormField
          label="可见范围"
          htmlFor="agent-visibility"
          disabled={disabled}
          description="组织可见需发布后对其他成员开放。"
          className="gap-1.5"
        >
          <SelectInput
            id="agent-visibility"
            disabled={disabled}
            value={visibilityField.value}
            options={VISIBILITY_OPTIONS}
            onValueChange={(next) => {
              if (next === 'private' || next === 'organization') visibilityField.onChange(next);
            }}
          />
        </FormField>
        <FormField
          label="标签"
          htmlFor="agent-tags"
          disabled={disabled}
          error={errors.tags?.message}
          description={errors.tags ? undefined : '用逗号分隔，最多 10 个。'}
          className="gap-1.5"
        >
          <Input
            disabled={disabled}
            id="agent-tags"
            value={tagsField.value}
            placeholder="客服、写作"
            aria-invalid={Boolean(errors.tags)}
            onChange={(event) => tagsField.onChange(event.target.value)}
          />
        </FormField>
        <FormField
          label="Slug"
          htmlFor="agent-slug"
          disabled
          description="创建后不可修改"
          className="gap-1.5 sm:col-span-2"
        >
          <Input id="agent-slug" value={agentSlug} className="font-mono" disabled />
        </FormField>
      </FieldGroup>
    </EditorSection>
  );
}

export function BehaviorSection({
  rhf,
  disabled,
  catalogs,
}: {
  rhf: UseFormReturn<AgentDraft, unknown, AgentDraft>;
  disabled: boolean;
  catalogs: AgentCatalogs;
}) {
  const errors = rhf.formState.errors;
  const modelField = useController({ control: rhf.control, name: 'model' }).field;
  const effortField = useController({ control: rhf.control, name: 'effort' }).field;
  const role = useWatch({ control: rhf.control, name: 'role' });

  return (
    <EditorSection id="behavior" title="行为">
      <FieldGroup className="gap-5">
        <Field
          data-disabled={disabled}
          orientation="horizontal"
          className="gap-3"
          data-invalid={Boolean(errors.model)}
        >
          <FieldContent>
            <FieldLabel htmlFor="agent-model">模型</FieldLabel>
            <FieldError id="agent-model-error">{errors.model?.message}</FieldError>
          </FieldContent>
          <Autocomplete
            disabled={disabled}
            value={modelField.value}
            onValueChange={(next) => modelField.onChange(next)}
            openOnFocus
            filter={(item, query) => {
              const needle = query.trim().toLowerCase();
              return !needle || models.includes(query) || item.label.toLowerCase().includes(needle);
            }}
          >
            <AutocompleteInput
              ref={modelField.ref}
              id="agent-model"
              onBlur={modelField.onBlur}
              aria-invalid={Boolean(errors.model)}
              mono
              className="w-64"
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
        </Field>
        <FormField
          label="推理强度"
          htmlFor="agent-effort"
          disabled={disabled}
          orientation="horizontal"
          className="gap-3"
        >
          <SelectInput
            id="agent-effort"
            disabled={disabled}
            value={effortField.value ?? ''}
            options={EFFORT_OPTIONS}
            triggerClassName="w-40"
            onValueChange={(value) =>
              effortField.onChange(value === '' ? undefined : (value as AgentInput['effort']))
            }
          />
        </FormField>
      </FieldGroup>

      <FormField
        label={role === '数字分身' ? '工作背景与表达方式' : '系统提示词'}
        htmlFor="agent-prompt"
        disabled={disabled}
        className="gap-1.5"
      >
        <Textarea
          {...rhf.register('systemPrompt')}
          disabled={disabled}
          id="agent-prompt"
          rows={16}
          className="font-mono leading-relaxed"
          placeholder="描述角色、边界与工作方式"
        />
      </FormField>

      <DraftPreview
        title="CLAUDE.md 草稿"
        view="claude"
        control={rhf.control}
        servers={catalogs.boundServers}
        skills={catalogs.boundSkills}
        subAgents={catalogs.boundSubAgents}
      />
    </EditorSection>
  );
}
