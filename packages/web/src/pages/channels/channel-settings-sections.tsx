import type {
  ChannelAgentBinding,
  ChannelDetail,
  ChannelMember,
  ChannelRole,
  channelMemberInputSchema,
} from '@agentport/shared';
import { Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Controller, type UseFormReturn } from 'react-hook-form';
import type { z } from 'zod';
import { AgentAvatar } from '../../components/agent/agent-avatar.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { FormField, SelectInput } from '../../components/form-fields.js';
import { MappedStatusBadge, type StatusMapEntry } from '../../components/list-scaffold.js';
import { ResourceMultiPicker } from '../../components/resource-multi-picker.js';
import { Button } from '../../components/ui/button.js';
import { Input } from '../../components/ui/input.js';
import { Switch } from '../../components/ui/switch.js';
import { shortId } from '../../lib/format.js';
import {
  type useAddChannelMember,
  useBindChannelAgent,
  useDisconnectChannelAgent,
  useRemoveChannelAgent,
  useRemoveChannelMember,
  useUpdateChannelAgent,
  useUpdateChannelMember,
} from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';

export const ROLE_LABEL: Record<ChannelRole, string> = {
  owner: '所有者',
  admin: '管理员',
  member: '成员',
  viewer: '只读',
};

const ROLE_OPTIONS = (Object.keys(ROLE_LABEL) as ChannelRole[]).map((value) => ({
  value,
  label: ROLE_LABEL[value],
}));

const BINDING_STATUS_MAP: Record<ChannelAgentBinding['status'], StatusMapEntry> = {
  active: { label: '已启用', tone: 'default' },
  disconnected: { label: '已断开', tone: 'outline' },
};

export interface ChannelAgentOption {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
}

export type ChannelMemberForm = UseFormReturn<
  z.input<typeof channelMemberInputSchema>,
  unknown,
  z.output<typeof channelMemberInputSchema>
>;

export function MembersSection({
  channel,
  businessId,
  role,
  form,
  addMember,
}: {
  channel: ChannelDetail;
  businessId: string | null;
  role: ChannelRole;
  form: ChannelMemberForm;
  addMember: ReturnType<typeof useAddChannelMember>;
}) {
  const updateMember = useUpdateChannelMember(channel.id);
  const removeMember = useRemoveChannelMember(channel.id);
  const [removing, setRemoving] = useState<ChannelMember | null>(null);
  const [roleDraft, setRoleDraft] = useState<Record<string, ChannelRole>>({});
  const {
    control,
    register,
    handleSubmit,
    reset,
    formState: { errors, isSubmitting },
  } = form;
  const addPending = addMember.isPending || isSubmitting;
  const roleOptions =
    role === 'owner' ? ROLE_OPTIONS : ROLE_OPTIONS.filter((item) => item.value !== 'owner');

  const changeRole = (member: ChannelMember, next: ChannelRole): void => {
    if (next === member.role) return;
    setRoleDraft((current) => ({ ...current, [member.businessId]: next }));
    updateMember.mutate(
      { businessId: member.businessId, role: next },
      {
        onSuccess: () => {
          toastSuccess('成员角色已更新');
          setRoleDraft(({ [member.businessId]: _removed, ...rest }) => rest);
        },
        onError: (error) => {
          toastError(error);
          setRoleDraft(({ [member.businessId]: _removed, ...rest }) => rest);
        },
      },
    );
  };

  return (
    <section className="flex flex-col gap-3 border-t border-line pt-5">
      <h2 className="text-sm font-medium text-fg">成员</h2>
      <ul className="flex flex-col">
        {channel.members.map((member) => {
          const label = member.name ?? shortId(member.businessId);
          const roleSaving =
            updateMember.isPending && updateMember.variables?.businessId === member.businessId;
          const canChangeRole =
            businessId !== null && member.businessId !== businessId && member.role !== 'owner';
          const canRemove =
            businessId !== null &&
            member.businessId !== businessId &&
            (role === 'owner' || member.role !== 'owner');
          return (
            <li
              key={member.businessId}
              className="flex min-w-0 items-center gap-3 border-b border-line py-2 last:border-b-0"
            >
              <span
                aria-hidden="true"
                className="flex size-7 shrink-0 items-center justify-center rounded-full bg-sunken text-2xs font-medium text-muted-foreground"
              >
                {label.slice(0, 1).toUpperCase()}
              </span>
              <span className="min-w-0 flex-1 truncate text-sm text-fg" title={label}>
                {label}
              </span>
              {canChangeRole ? (
                <div className="w-24 shrink-0">
                  <SelectInput
                    value={roleDraft[member.businessId] ?? member.role}
                    onValueChange={(next) => changeRole(member, next as ChannelRole)}
                    options={roleOptions}
                    disabled={roleSaving}
                    aria-label={`${label} 的角色`}
                  />
                </div>
              ) : (
                <span className="shrink-0 text-xs text-muted-foreground">
                  {ROLE_LABEL[member.role]}
                </span>
              )}
              {canRemove ? (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`移除 ${label}`}
                  disabled={removeMember.isPending && removeMember.variables === member.businessId}
                  onClick={() => setRemoving(member)}
                >
                  <Trash2 aria-hidden="true" className="text-destructive" />
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
      {businessId !== null ? (
        <form
          className="flex flex-col gap-3"
          noValidate
          onSubmit={handleSubmit(async (values) => {
            try {
              await addMember.mutateAsync(values);
              reset();
              toastSuccess('成员已添加');
            } catch (error) {
              toastError(error);
            }
          })}
        >
          <div className="flex flex-col gap-3 sm:flex-row">
            <FormField
              label="业务 ID"
              htmlFor="channel-settings-member-business-id"
              description="可从成员的账号详情中获取。"
              error={errors.businessId?.message}
              disabled={addPending}
              className="min-w-0 flex-1"
            >
              <Input
                {...register('businessId')}
                id="channel-settings-member-business-id"
                placeholder="biz_..."
                disabled={addPending}
                aria-invalid={Boolean(errors.businessId)}
                aria-describedby={
                  errors.businessId
                    ? 'channel-settings-member-business-id-error'
                    : 'channel-settings-member-business-id-hint'
                }
              />
            </FormField>
            <FormField
              label="角色"
              htmlFor="channel-settings-member-role"
              disabled={addPending}
              className="w-32 shrink-0"
            >
              <Controller
                control={control}
                name="role"
                render={({ field }) => (
                  <SelectInput
                    id="channel-settings-member-role"
                    value={field.value ?? 'member'}
                    onValueChange={field.onChange}
                    onBlur={field.onBlur}
                    triggerRef={field.ref}
                    options={roleOptions}
                    disabled={addPending}
                  />
                )}
              />
            </FormField>
          </div>
          <div className="flex justify-end">
            <Button type="submit" size="sm" disabled={addPending} aria-busy={addPending}>
              {addPending ? '添加中…' : '添加成员'}
            </Button>
          </div>
        </form>
      ) : null}
      <ConfirmDialog
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title="移除成员？"
        description={
          removing
            ? `${removing.name ?? shortId(removing.businessId)} 将不能再访问该频道，其进行中的运行会停止。`
            : ''
        }
        confirmLabel="移除"
        onConfirm={async () => {
          if (!removing) return;
          await removeMember.mutateAsync(removing.businessId);
          toastSuccess('成员已移除');
        }}
      />
    </section>
  );
}

export function AgentsSection({
  channel,
  agents,
}: {
  channel: ChannelDetail;
  agents: ChannelAgentOption[];
}) {
  const bind = useBindChannelAgent(channel.id);
  const update = useUpdateChannelAgent(channel.id);
  const disconnect = useDisconnectChannelAgent(channel.id);
  const remove = useRemoveChannelAgent(channel.id);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [confirmAction, setConfirmAction] = useState<{
    kind: 'disconnect' | 'remove';
    binding: ChannelAgentBinding;
  } | null>(null);

  const bound = new Set(channel.agentBindings.map((b) => b.agentId));
  const bindable = agents.filter((agent) => agent.enabled && !bound.has(agent.id));
  const agentById = new Map(agents.map((agent) => [agent.id, agent]));
  const nameOf = (b: ChannelAgentBinding): string =>
    agentById.get(b.agentId)?.name ?? shortId(b.agentId);

  const bindSelected = async (): Promise<void> => {
    if (selectedIds.length === 0) return;
    try {
      await Promise.all(selectedIds.map((agentId) => bind.mutateAsync({ agentId })));
      setSelectedIds([]);
      toastSuccess('智能体已绑定');
    } catch (error) {
      toastError(error);
    }
  };

  return (
    <section className="flex flex-col gap-3 border-t border-line pt-5">
      <h2 className="text-sm font-medium text-fg">智能体</h2>
      <ul className="flex flex-col">
        {channel.agentBindings.map((binding) => {
          const label = nameOf(binding);
          const disconnectingThis =
            disconnect.isPending && disconnect.variables === binding.agentId;
          const updatingThis = update.isPending && update.variables?.agentId === binding.agentId;
          return (
            <li
              key={binding.agentId}
              className="flex min-w-0 items-center gap-3 border-b border-line py-2 last:border-b-0"
            >
              <AgentAvatar
                agent={agentById.get(binding.agentId) ?? { name: label, description: '' }}
                className="size-7"
              />
              <span className="min-w-0 flex-1 truncate text-sm text-fg" title={label}>
                {label}
              </span>
              <MappedStatusBadge value={binding.status} map={BINDING_STATUS_MAP} />
              <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                响应 @all
                <Switch
                  size="sm"
                  checked={binding.autoWakeOnAll}
                  disabled={binding.status === 'disconnected' || updatingThis}
                  aria-label={`${label} 响应 @all`}
                  onCheckedChange={(checked) =>
                    update.mutate(
                      { agentId: binding.agentId, autoWakeOnAll: checked },
                      {
                        onSuccess: () =>
                          toastSuccess(
                            checked
                              ? `已开启「${label}」的 @all 响应`
                              : `已关闭「${label}」的 @all 响应`,
                          ),
                        onError: (error) => toastError(error),
                      },
                    )
                  }
                />
              </span>
              {binding.status !== 'disconnected' ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={disconnectingThis}
                  aria-busy={disconnectingThis}
                  aria-label={`断开 ${label}`}
                  onClick={() => setConfirmAction({ kind: 'disconnect', binding })}
                >
                  断开
                </Button>
              ) : null}
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`移除 ${label}`}
                disabled={remove.isPending && remove.variables === binding.agentId}
                onClick={() => setConfirmAction({ kind: 'remove', binding })}
              >
                <Trash2 aria-hidden="true" className="text-destructive" />
              </Button>
            </li>
          );
        })}
      </ul>
      <p className="text-xs text-muted-foreground">
        开启「响应 @all」的智能体会被「通知全部」唤醒。
      </p>
      {bindable.length > 0 ? (
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <ResourceMultiPicker
              options={bindable.map((agent) => ({
                id: agent.id,
                label: agent.name,
                ...(agent.description ? { subtitle: agent.description } : {}),
              }))}
              value={selectedIds}
              onValueChange={setSelectedIds}
              disabled={bind.isPending}
              chipsLabel="待绑定的智能体"
              inputLabel="选择要绑定的智能体"
              placeholder="选择智能体"
            />
          </div>
          <Button
            size="sm"
            disabled={selectedIds.length === 0 || bind.isPending}
            aria-busy={bind.isPending}
            onClick={() => void bindSelected()}
          >
            <Plus aria-hidden="true" />
            绑定智能体
          </Button>
        </div>
      ) : null}
      <ConfirmDialog
        open={confirmAction !== null}
        onClose={() => setConfirmAction(null)}
        title={confirmAction?.kind === 'disconnect' ? '断开智能体？' : '移除智能体？'}
        description={
          confirmAction === null
            ? ''
            : confirmAction.kind === 'disconnect'
              ? `${nameOf(confirmAction.binding)} 的活动运行会停止，之后不再响应频道消息。`
              : `${nameOf(confirmAction.binding)} 将不再出现在该频道，其进行中的运行会停止。`
        }
        confirmLabel={confirmAction?.kind === 'disconnect' ? '断开' : '移除'}
        onConfirm={async () => {
          if (!confirmAction) return;
          if (confirmAction.kind === 'disconnect') {
            await disconnect.mutateAsync(confirmAction.binding.agentId);
            toastSuccess('智能体已断开');
          } else {
            await remove.mutateAsync(confirmAction.binding.agentId);
            toastSuccess('智能体已移除');
          }
        }}
      />
    </section>
  );
}
