import {
  type ChannelAgentBinding,
  type ChannelDetail,
  type ChannelMember,
  type ChannelRole,
  channelMemberInputSchema,
  channelUpdateSchema,
} from '@agentport/shared';
import { useNavigate } from '@tanstack/react-router';
import { Plus, Settings, Trash2 } from 'lucide-react';
import { type ReactNode, useRef, useState } from 'react';
import type { UseFormReturn } from 'react-hook-form';
import type { z } from 'zod';
import { AgentAvatar } from '../../components/agent/agent-avatar.js';
import {
  FormDialog,
  RhfInput,
  RhfSelect,
  RhfTextarea,
  SelectInput,
} from '../../components/form-fields.js';
import {
  ActionConfirm,
  MappedStatusBadge,
  type StatusMapEntry,
  useActionConfirm,
} from '../../components/list-scaffold.js';
import { ResourceMultiPicker } from '../../components/resource-multi-picker.js';
import { Button } from '../../components/ui/button.js';
import { Switch } from '../../components/ui/switch.js';
import { shortId } from '../../lib/format.js';
import {
  useAddChannelMember,
  useBindChannelAgent,
  useCloseChannel,
  useDisconnectChannelAgent,
  useRemoveChannelAgent,
  useRemoveChannelMember,
  useUpdateChannel,
  useUpdateChannelAgent,
  useUpdateChannelMember,
} from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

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

type ChannelMemberForm = UseFormReturn<
  z.input<typeof channelMemberInputSchema>,
  unknown,
  z.output<typeof channelMemberInputSchema>
>;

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
  const basic = useZodForm(channelUpdateSchema, {
    defaultValues: { name: channel.name, description: channel.description ?? '' },
  });
  const member = useZodForm(channelMemberInputSchema, {
    defaultValues: { businessId: '', role: 'member' },
  });
  const savingBasic = update.isPending || basic.formState.isSubmitting;
  const pending =
    close.isPending || savingBasic || addMember.isPending || member.formState.isSubmitting;
  const finishCloseRef = useRef<(() => void) | null>(null);
  const closeConfirm = useActionConfirm<true>(async () => {
    await close.mutateAsync();
    toastSuccess('频道已关闭');
    finishCloseRef.current?.();
    void navigate({ to: '/channels', ignoreBlocker: true });
  });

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
      {(controls) => {
        finishCloseRef.current = controls.finish;
        return (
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
                      description: description || null,
                    });
                    toastSuccess('基本信息已保存');
                    basic.reset({ name: saved.name, description: saved.description ?? '' });
                  } catch (error) {
                    toastError(error);
                  }
                })}
              >
                <RhfInput
                  control={basic.control}
                  name="name"
                  id="channel-settings-name"
                  label="名称"
                  required
                  placeholder="例如：产品发布"
                  disabled={savingBasic}
                />
                <RhfTextarea
                  control={basic.control}
                  name="description"
                  id="channel-settings-description"
                  label="描述"
                  rows={3}
                  placeholder="这个频道用来做什么"
                  disabled={savingBasic}
                />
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
                  <Button variant="destructive" onClick={() => closeConfirm.ask(true)}>
                    关闭频道
                  </Button>
                </div>
                <ActionConfirm
                  state={closeConfirm}
                  title="关闭频道？"
                  description="关闭后历史仍可查看，但不能再发消息或触发智能体，进行中的运行会停止。"
                  confirmLabel="关闭频道"
                />
              </section>
            ) : null}
          </div>
        );
      }}
    </FormDialog>
  );
}

function MembersSection({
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
  const removeConfirm = useActionConfirm<ChannelMember>(async (member) => {
    await removeMember.mutateAsync(member.businessId);
    toastSuccess('成员已移除');
  });
  const [roleDraft, setRoleDraft] = useState<Record<string, ChannelRole>>({});
  const addPending = addMember.isPending || form.formState.isSubmitting;
  const roleOptions =
    role === 'owner' ? ROLE_OPTIONS : ROLE_OPTIONS.filter((item) => item.value !== 'owner');

  const changeRole = (member: ChannelMember, next: ChannelRole): void => {
    if (next === member.role) return;
    setRoleDraft((cur) => ({ ...cur, [member.businessId]: next }));
    const dropDraft = () => setRoleDraft(({ [member.businessId]: _, ...rest }) => rest);
    updateMember.mutate(
      { businessId: member.businessId, role: next },
      {
        onSuccess: () => {
          toastSuccess('成员角色已更新');
          dropDraft();
        },
        onError: (err) => {
          toastError(err);
          dropDraft();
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
                  onClick={() => removeConfirm.ask(member)}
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
          onSubmit={form.handleSubmit(async (values) => {
            try {
              await addMember.mutateAsync(values);
              form.reset();
              toastSuccess('成员已添加');
            } catch (error) {
              toastError(error);
            }
          })}
        >
          <div className="flex flex-col gap-3 sm:flex-row">
            <RhfInput
              control={form.control}
              name="businessId"
              id="channel-settings-member-business-id"
              label="业务 ID"
              description="可从成员的账号详情中获取。"
              placeholder="biz_..."
              disabled={addPending}
              className="min-w-0 flex-1"
            />
            <RhfSelect
              control={form.control}
              name="role"
              id="channel-settings-member-role"
              label="角色"
              options={roleOptions}
              disabled={addPending}
              className="w-32 shrink-0"
            />
          </div>
          <div className="flex justify-end">
            <Button type="submit" size="sm" disabled={addPending} aria-busy={addPending}>
              {addPending ? '添加中…' : '添加成员'}
            </Button>
          </div>
        </form>
      ) : null}
      <ActionConfirm
        state={removeConfirm}
        title="移除成员？"
        description={(m) =>
          `${m.name ?? shortId(m.businessId)} 将不能再访问该频道，其进行中的运行会停止。`
        }
        confirmLabel="移除"
      />
    </section>
  );
}

function AgentsSection({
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

  const bound = new Set(channel.agentBindings.map((b) => b.agentId));
  const bindable = agents.filter((agent) => agent.enabled && !bound.has(agent.id));
  const agentById = new Map(agents.map((agent) => [agent.id, agent]));
  const nameOf = (b: ChannelAgentBinding) => agentById.get(b.agentId)?.name ?? shortId(b.agentId);

  const agentConfirm = useActionConfirm<{
    kind: 'disconnect' | 'remove';
    binding: ChannelAgentBinding;
  }>(async ({ kind, binding }) => {
    await (kind === 'disconnect' ? disconnect : remove).mutateAsync(binding.agentId);
    toastSuccess(kind === 'disconnect' ? '智能体已断开' : '智能体已移除');
  });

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
                        onError: toastError,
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
                  onClick={() => agentConfirm.ask({ kind: 'disconnect', binding })}
                >
                  断开
                </Button>
              ) : null}
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`移除 ${label}`}
                disabled={remove.isPending && remove.variables === binding.agentId}
                onClick={() => agentConfirm.ask({ kind: 'remove', binding })}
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
              options={bindable.map((a) => ({
                id: a.id,
                label: a.name,
                ...(a.description ? { subtitle: a.description } : {}),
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
      <ActionConfirm
        state={agentConfirm}
        title={(c) => (c.kind === 'disconnect' ? '断开智能体？' : '移除智能体？')}
        description={(c) =>
          c.kind === 'disconnect'
            ? `${nameOf(c.binding)} 的活动运行会停止，之后不再响应频道消息。`
            : `${nameOf(c.binding)} 将不再出现在该频道，其进行中的运行会停止。`
        }
        confirmLabel={agentConfirm.target?.kind === 'disconnect' ? '断开' : '移除'}
      />
    </section>
  );
}
