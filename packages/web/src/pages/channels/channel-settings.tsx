import {
  type ChannelDetail,
  type ChannelRole,
  channelMemberInputSchema,
  channelUpdateSchema,
} from '@agentport/shared';
import { useNavigate } from '@tanstack/react-router';
import { Settings } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { FormDialog, FormField } from '../../components/form-fields.js';
import { Button } from '../../components/ui/button.js';
import { Input } from '../../components/ui/input.js';
import { Textarea } from '../../components/ui/textarea.js';
import { useAddChannelMember, useCloseChannel, useUpdateChannel } from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import {
  AgentsSection,
  type ChannelAgentOption,
  MembersSection,
} from './channel-settings-sections.js';

export { ROLE_LABEL } from './channel-settings-sections.js';

export function ChannelSettingsButton({
  channel,
  businessId,
  role,
  agents,
}: {
  channel: ChannelDetail;
  businessId: string | null;
  role: ChannelRole | null;
  agents: ChannelAgentOption[];
}): ReactNode {
  const [open, setOpen] = useState(false);
  if ((role !== 'owner' && role !== 'admin') || (channel.archivedAt !== null && !open)) return null;
  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        <Settings aria-hidden="true" />
        频道设置
      </Button>
      {open ? (
        <ChannelSettingsDialog
          channel={channel}
          businessId={businessId}
          role={role}
          agents={agents}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

function ChannelSettingsDialog({
  channel,
  businessId,
  role,
  agents,
  onClose,
}: {
  channel: ChannelDetail;
  businessId: string | null;
  role: ChannelRole;
  agents: ChannelAgentOption[];
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const update = useUpdateChannel(channel.id);
  const close = useCloseChannel(channel.id);
  const addMember = useAddChannelMember(channel.id);
  const [confirmClose, setConfirmClose] = useState(false);
  const basic = useZodForm(channelUpdateSchema, {
    defaultValues: { name: channel.name, description: channel.description ?? '' },
  });
  const member = useZodForm(channelMemberInputSchema, {
    defaultValues: { businessId: '', role: 'member' },
  });
  const pending =
    close.isPending ||
    update.isPending ||
    basic.formState.isSubmitting ||
    addMember.isPending ||
    member.formState.isSubmitting;
  const savingBasic = update.isPending || basic.formState.isSubmitting;

  return (
    <FormDialog
      readOnly
      title="频道设置"
      size="lg"
      isDirty={basic.formState.isDirty || member.formState.isDirty}
      isSubmitting={pending}
      confirmDiscard={{ draft: '频道设置草稿会丢失。' }}
      onClose={onClose}
    >
      {(controls) => (
        <div className="flex flex-col gap-5">
          <section className="flex flex-col gap-3">
            <h2 className="text-sm font-medium text-fg">基本信息</h2>
            <form
              className="flex flex-col gap-3"
              noValidate
              onSubmit={basic.handleSubmit(async (values) => {
                const description = values.description?.trim();
                try {
                  const saved = await update.mutateAsync({
                    ...(values.name === undefined ? {} : { name: values.name }),
                    description: description ? description : null,
                  });
                  toastSuccess('基本信息已保存');
                  basic.reset({ name: saved.name, description: saved.description ?? '' });
                } catch (error) {
                  toastError(error);
                }
              })}
            >
              <FormField
                label="名称"
                htmlFor="channel-settings-name"
                required
                error={basic.formState.errors.name?.message}
                disabled={savingBasic}
              >
                <Input
                  {...basic.register('name')}
                  id="channel-settings-name"
                  placeholder="例如：产品发布"
                  disabled={savingBasic}
                  aria-invalid={Boolean(basic.formState.errors.name)}
                  aria-describedby={
                    basic.formState.errors.name ? 'channel-settings-name-error' : undefined
                  }
                />
              </FormField>
              <FormField
                label="描述"
                htmlFor="channel-settings-description"
                error={basic.formState.errors.description?.message}
                disabled={savingBasic}
              >
                <Textarea
                  {...basic.register('description')}
                  id="channel-settings-description"
                  rows={3}
                  placeholder="这个频道用来做什么"
                  disabled={savingBasic}
                  aria-invalid={Boolean(basic.formState.errors.description)}
                  aria-describedby={
                    basic.formState.errors.description
                      ? 'channel-settings-description-error'
                      : undefined
                  }
                />
              </FormField>
              <div className="flex justify-end">
                <Button
                  type="submit"
                  size="sm"
                  disabled={savingBasic || !basic.formState.isDirty}
                  aria-busy={savingBasic}
                >
                  {savingBasic ? '保存中…' : '保存'}
                </Button>
              </div>
            </form>
          </section>

          <MembersSection
            channel={channel}
            businessId={businessId}
            role={role}
            form={member}
            addMember={addMember}
          />
          <AgentsSection channel={channel} agents={agents} />

          {role === 'owner' ? (
            <section className="flex flex-col gap-3 border-t border-line pt-5">
              <h2 className="text-sm font-medium text-fg">关闭频道</h2>
              <div className="flex items-center justify-between gap-4">
                <p className="text-sm text-muted-foreground">
                  关闭后历史仍可查看，但不能再发消息或触发智能体，进行中的运行会停止。
                </p>
                <Button variant="destructive" onClick={() => setConfirmClose(true)}>
                  关闭频道
                </Button>
              </div>
              <ConfirmDialog
                open={confirmClose}
                onClose={() => setConfirmClose(false)}
                title="关闭频道？"
                description="关闭后历史仍可查看，但不能再发消息或触发智能体，进行中的运行会停止。"
                confirmLabel="关闭频道"
                onConfirm={async () => {
                  await close.mutateAsync();
                  toastSuccess('频道已关闭');
                  controls.finish();
                  void navigate({ to: '/channels', ignoreBlocker: true });
                }}
              />
            </section>
          ) : null}
        </div>
      )}
    </FormDialog>
  );
}
