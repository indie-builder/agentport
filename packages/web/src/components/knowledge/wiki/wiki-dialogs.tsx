import { useRef, useState } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import { errorMessage, type KnowledgeWikiPageDetail } from '../../../lib/api.js';
import {
  useCreateKnowledgeWikiPage,
  useKnowledgeWikiDiff,
  useSaveKnowledgeWikiPage,
} from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';
import { useZodForm } from '../../../lib/use-zod-form.js';
import { FormDialog, FormField, NumberField, SelectInput } from '../../form-fields.js';
import { DiffViewerDialog } from '../../list-scaffold.js';
import { FieldGroup } from '../../ui/field.js';
import { Input } from '../../ui/input.js';
import { type WikiPageSummary, wikiTreePages } from './wiki-links.js';

const wikiOrganizeFormSchema = z.object({ parentId: z.string(), position: z.string() });
const wikiPageFormSchema = z.object({
  title: z.string(),
  slug: z.string(),
  parentId: z.string(),
  position: z.string(),
});

function PositionField({
  id,
  value,
  disabled,
  invalid,
  inputRef,
  onChange,
  onBlur,
}: {
  id: string;
  value: string;
  disabled: boolean;
  invalid: boolean;
  inputRef: (instance: HTMLInputElement | null) => void;
  onChange: (value: string) => void;
  onBlur: () => void;
}) {
  const trimmed = value.trim();
  const parsed = trimmed === '' ? Number.NaN : Number(trimmed);
  return (
    <FormField
      label="排序"
      htmlFor={id}
      error={invalid ? '需为非负整数' : null}
      className="gap-1.5"
    >
      <NumberField
        id={id}
        value={Number.isFinite(parsed) ? parsed : null}
        step={1}
        disabled={disabled}
        inputMode="numeric"
        controlRef={inputRef}
        onBlur={onBlur}
        onValueChange={(next) => onChange(next === null ? '' : String(next))}
      />
    </FormField>
  );
}

export function WikiOrganizeDialog({
  baseId,
  page,
  pages,
  onClose,
}: {
  baseId: string;
  page: KnowledgeWikiPageDetail;
  pages: WikiPageSummary[];
  onClose: () => void;
}) {
  const save = useSaveKnowledgeWikiPage(baseId);
  const finishRef = useRef<() => void>(onClose);
  const { control, handleSubmit, watch, formState } = useZodForm(wikiOrganizeFormSchema, {
    defaultValues: { parentId: page.parentId ?? 'null', position: String(page.position ?? 0) },
  });
  const [expectedVersion] = useState(() => page.versions[0]?.id ?? null);
  const [error, setError] = useState<string | null>(null);
  const parsedPosition = Number(watch('position'));
  const invalidPosition = !Number.isInteger(parsedPosition) || parsedPosition < 0;
  const descendants = new Set<string>();
  const collect = (id: string): void => {
    descendants.add(id);
    for (const child of pages) if ((child.parentId ?? null) === id) collect(child.id);
  };
  collect(page.id);
  const options = [
    { value: 'null', label: '顶层' },
    ...wikiTreePages(pages.filter((item) => !descendants.has(item.id))).map(
      ({ page: item, depth }) => ({
        value: item.id,
        label: `${'　'.repeat(depth)}${item.title}`,
      }),
    ),
  ];

  const submit = handleSubmit((values) => {
    setError(null);
    const parsed = Number(values.position);
    if (!Number.isInteger(parsed) || parsed < 0) return;
    save.mutate(
      {
        pageId: page.id,
        patch: {
          parentId: values.parentId === 'null' ? null : values.parentId,
          position: parsed,
          expectedVersion,
        },
      },
      {
        onSuccess: () => {
          toastSuccess('Wiki 目录已更新');
          finishRef.current();
        },
        onError: (reason) => setError(errorMessage(reason)),
      },
    );
  });

  return (
    <FormDialog
      onClose={onClose}
      title="组织 Wiki 页面"
      size="md"
      isDirty={formState.isDirty}
      isSubmitting={save.isPending}
      submitDisabled={invalidPosition}
      error={error}
      onSubmit={submit}
      confirmDiscard={{ draft: '目录设置会丢失。' }}
    >
      {(controls) => {
        finishRef.current = controls.finish;
        return (
          <FieldGroup className="grid gap-3 sm:grid-cols-2">
            <FormField label="上级页面" htmlFor="wiki-parent" className="gap-1.5">
              <Controller
                name="parentId"
                control={control}
                render={({ field }) => (
                  <SelectInput
                    id="wiki-parent"
                    value={field.value}
                    disabled={save.isPending}
                    onValueChange={field.onChange}
                    options={options}
                  />
                )}
              />
            </FormField>
            <Controller
              name="position"
              control={control}
              render={({ field }) => (
                <PositionField
                  id="wiki-position"
                  value={field.value}
                  disabled={save.isPending}
                  invalid={invalidPosition}
                  inputRef={field.ref}
                  onChange={field.onChange}
                  onBlur={field.onBlur}
                />
              )}
            />
          </FieldGroup>
        );
      }}
    </FormDialog>
  );
}

export function WikiDiffDialog({
  pageId,
  fromVersionId,
  toVersionId,
  onClose,
}: {
  pageId: string;
  fromVersionId: string;
  toVersionId: string;
  onClose: () => void;
}) {
  const diff = useKnowledgeWikiDiff(pageId, fromVersionId, toVersionId);
  return (
    <DiffViewerDialog
      onClose={onClose}
      title="版本贡献差异"
      addedLines={diff.data?.addedLines ?? []}
      removedLines={diff.data?.removedLines ?? []}
      isLoading={diff.isPending}
      error={diff.isError ? diff.error : undefined}
      onRetry={() => void diff.refetch()}
      footerSlot={
        diff.data ? (
          <div className="flex flex-wrap gap-4 text-2xs">
            <div className="flex flex-col gap-1">
              <span className="font-medium text-fg">新增来源</span>
              <span className="text-muted-foreground">
                {diff.data.addedSourceChunkIds.length === 0
                  ? '无'
                  : diff.data.addedSourceChunkIds.join(', ')}
              </span>
            </div>
            <div className="flex flex-col gap-1">
              <span className="font-medium text-fg">移除来源</span>
              <span className="text-muted-foreground">
                {diff.data.removedSourceChunkIds.length === 0
                  ? '无'
                  : diff.data.removedSourceChunkIds.join(', ')}
              </span>
            </div>
          </div>
        ) : null
      }
    />
  );
}

export function CreateWikiPageDialog({
  baseId,
  pages,
  initialParentId,
  onClose,
  onCreated,
}: {
  baseId: string;
  pages: WikiPageSummary[];
  initialParentId: string | null;
  onClose: () => void;
  onCreated: (page: { id: string }) => void;
}) {
  const create = useCreateKnowledgeWikiPage(baseId);
  const finishRef = useRef<() => void>(onClose);
  const { register, control, handleSubmit, watch, formState } = useZodForm(wikiPageFormSchema, {
    defaultValues: { title: '', slug: '', parentId: initialParentId ?? 'null', position: '0' },
  });
  const [titleValue, slugValue, positionValue] = watch(['title', 'slug', 'position']);
  const slugValid = /^[a-z0-9][a-z0-9-_]*$/.test(slugValue);
  const parsedPosition = Number(positionValue);
  const invalidPosition = !Number.isInteger(parsedPosition) || parsedPosition < 0;
  const parentOptions = [
    { value: 'null', label: '顶层' },
    ...wikiTreePages(pages).map(({ page, depth }) => ({
      value: page.id,
      label: `${'　'.repeat(depth)}${page.title}`,
    })),
  ];

  const submit = handleSubmit((values) => {
    const parsed = Number(values.position);
    if (!Number.isInteger(parsed) || parsed < 0) return;
    create.mutate(
      {
        slug: values.slug,
        title: values.title.trim(),
        parentId: values.parentId === 'null' ? null : values.parentId,
        position: parsed,
      },
      {
        onSuccess: (page) => {
          toastSuccess('Wiki 页面已创建');
          onCreated(page);
          finishRef.current();
        },
        onError: toastError,
      },
    );
  });

  return (
    <FormDialog
      onClose={onClose}
      title="新建 Wiki 页面"
      size="md"
      isDirty={formState.isDirty}
      isSubmitting={create.isPending}
      submitDisabled={titleValue.trim() === '' || !slugValid || invalidPosition}
      submitLabel="创建"
      submittingLabel="创建中…"
      onSubmit={submit}
      confirmDiscard={{ draft: 'Wiki 页面草稿会丢失。' }}
    >
      {(controls) => {
        finishRef.current = controls.finish;
        return (
          <>
            <FieldGroup>
              <FormField label="标题" htmlFor="wiki-title" required className="gap-1.5">
                <Input id="wiki-title" {...register('title')} disabled={create.isPending} />
              </FormField>
              <FormField
                label="Slug"
                htmlFor="wiki-slug"
                required
                error={slugValue !== '' && !slugValid ? '仅允许小写字母、数字、- 和 _' : null}
                errorId="wiki-slug-error"
                className="gap-1.5"
              >
                <Input
                  id="wiki-slug"
                  {...register('slug')}
                  disabled={create.isPending}
                  aria-invalid={slugValue !== '' && !slugValid}
                  aria-describedby={slugValue !== '' && !slugValid ? 'wiki-slug-error' : undefined}
                  className="font-mono"
                />
              </FormField>
            </FieldGroup>
            <FieldGroup className="grid gap-3 sm:grid-cols-2">
              <FormField label="上级页面" htmlFor="wiki-create-parent" className="gap-1.5">
                <Controller
                  name="parentId"
                  control={control}
                  render={({ field }) => (
                    <SelectInput
                      id="wiki-create-parent"
                      value={field.value}
                      disabled={create.isPending}
                      onValueChange={field.onChange}
                      options={parentOptions}
                    />
                  )}
                />
              </FormField>
              <Controller
                name="position"
                control={control}
                render={({ field }) => (
                  <PositionField
                    id="wiki-create-position"
                    value={field.value}
                    disabled={create.isPending}
                    invalid={invalidPosition}
                    inputRef={field.ref}
                    onChange={field.onChange}
                    onBlur={field.onBlur}
                  />
                )}
              />
            </FieldGroup>
          </>
        );
      }}
    </FormDialog>
  );
}
