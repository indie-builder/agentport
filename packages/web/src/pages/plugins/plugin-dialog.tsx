import { type PluginWithAgentCount, pluginInputSchema } from '@agentport/shared';
import { useEffect } from 'react';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { FormDialog, FormField } from '../../components/form-fields.js';
import { useEntitySnapshot } from '../../components/list-scaffold.js';
import { FieldGroup } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { useDeletePlugin, useUpdatePlugin } from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

const pluginFormSchema = pluginInputSchema.pick({ slug: true, name: true, description: true });

export function PluginDialog({
  plugin,
  onClose,
  finalFocus,
}: {
  plugin: PluginWithAgentCount | null;
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
}) {
  const snapshot = useEntitySnapshot(plugin);
  const update = useUpdatePlugin();
  const pending = update.isPending;
  const form = useZodForm(pluginFormSchema, {
    defaultValues: {
      slug: snapshot?.slug ?? '',
      name: snapshot?.name ?? '',
      description: snapshot?.description ?? '',
    },
  });

  useEffect(() => {
    if (!plugin) return;
    form.reset({
      slug: plugin.slug,
      name: plugin.name,
      description: plugin.description,
    });
  }, [plugin, form]);

  if (!snapshot) return null;

  const errors = form.formState.errors;
  const submit = form.handleSubmit((values) => {
    if (pending || !plugin) return;
    update.mutate(
      {
        id: plugin.id,
        input: { name: values.name, description: values.description },
        expectedUpdatedAt: plugin.updatedAt,
      },
      {
        onSuccess: () => {
          toastSuccess('插件已保存');
          form.reset(values);
          onClose();
        },
        onError: toastError,
      },
    );
  });

  return (
    <FormDialog
      open={plugin !== null}
      onClose={onClose}
      title="编辑插件"
      formId="plugin-edit-form"
      finalFocus={finalFocus}
      isDirty={form.formState.isDirty}
      isSubmitting={pending}
      onSubmit={submit}
      confirmDiscard={{ draft: '插件名称与描述的修改会丢失。' }}
    >
      <FieldGroup>
        <FormField label="标识" htmlFor="plugin-slug" disabled={pending}>
          <Input id="plugin-slug" value={snapshot.slug} disabled className="font-mono" />
        </FormField>
        <FormField
          label="名称"
          htmlFor="plugin-name"
          disabled={pending}
          error={errors.name?.message}
        >
          <Input
            id="plugin-name"
            {...form.register('name')}
            disabled={pending}
            aria-invalid={errors.name ? true : undefined}
          />
        </FormField>
        <FormField
          label="描述"
          htmlFor="plugin-description"
          disabled={pending}
          error={errors.description?.message}
        >
          <Input
            id="plugin-description"
            {...form.register('description')}
            disabled={pending}
            aria-invalid={errors.description ? true : undefined}
          />
        </FormField>
      </FieldGroup>
    </FormDialog>
  );
}

export function DeletePluginDialog({
  plugin,
  onClose,
  finalFocus,
}: {
  plugin: PluginWithAgentCount | null;
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
}) {
  const snapshot = useEntitySnapshot(plugin);
  const remove = useDeletePlugin();
  if (!snapshot) return null;
  return (
    <ConfirmDialog
      open={plugin !== null}
      title="删除插件"
      description={`「${snapshot.name}」及其所有文件将被删除，绑定的 ${snapshot.agentCount} 个专家会失去它。`}
      confirmLabel="删除"
      finalFocus={finalFocus}
      onClose={onClose}
      onConfirm={() =>
        remove.mutateAsync(snapshot.id).then(() => {
          toastSuccess('插件已删除');
        })
      }
    />
  );
}
