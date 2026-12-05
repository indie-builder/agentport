import {
  type ChannelDetail,
  type ChannelMember,
  type ChannelRole,
  channelHandoffInputSchema,
  channelMemberInputSchema,
  channelUpdateSchema,
} from '@agentport/shared';
import { useNavigate } from '@tanstack/react-router';
import { Plus, Settings, Trash2 } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { AgentAvatar } from '../../components/agent/agent-avatar.js';
import { AgentPicker } from '../../components/agent/agent-picker.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { DetailInspector, InspectorSection } from '../../components/detail-inspector.js';
import { DraftGuardDialogs, useDraftGuard } from '../../components/draft-guard.js';
import { FormDialog, FormField, SelectField, TextareaField } from '../../components/form-dialog.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import * as S from '../../components/ui/select.js';
import { Switch } from '../../components/ui/switch.js';
import { shortId } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

export const ROLE_LABEL: Record<ChannelRole, string> = {
  owner: '所有者',
  admin: '管理员',
  member: '成员',
  viewer: '只读',
};
const ROLE_OPTS = (Object.keys(ROLE_LABEL) as ChannelRole[]).map((value) => ({
  value,
  label: ROLE_LABEL[value],
}));
const ROW_CLS = 'flex min-w-0 items-center gap-3 border-b border-line py-2 last:border-b-0';
const INIT_CLS =
  'flex size-7 shrink-0 items-center justify-center rounded-full bg-sunken text-2xs font-medium text-muted-foreground';
type AgentOpt = { id: string; name: string; description: string; enabled: boolean };
type ConfirmSpec = {
  title: string;
  description: string;
  confirmLabel: string;
  onConfirm: () => Promise<void>;
};

const handoffSchema = z.object({
  targetAgentId: z
    .string()
    .nullable()
    .transform((v) => v ?? '')
    .pipe(z.string().min(1, '请选择目标智能体')),
  note: channelHandoffInputSchema.shape.note,
});

const isBusy = (m: { isPending: boolean; variables: unknown }, v: unknown) =>
  m.isPending && m.variables === v;

export function ChannelHandoffDialog(p: {
  channelId: string;
  sourceRunId: string;
  sourceAgentId: string;
  agents: { agentId: string; name: string }[];
  onClose: () => void;
}) {
  const handoff = Q.useChannelHandoff(p.channelId);
  const opts = p.agents
    .filter((a) => a.agentId !== p.sourceAgentId)
    .map((a) => ({ value: a.agentId, label: a.name }));
  return (
    <FormDialog
      title="交接运行"
      description="交接消息、上下文摘要和成果附件将发送到本频道，频道成员可见。"
      schema={handoffSchema}
      defaultValues={{ targetAgentId: null, note: '' }}
      submitLabel="确认交接"
      pendingLabel="交接中…"
      pending={handoff.isPending}
      onClose={p.onClose}
      onSubmit={async ({ targetAgentId, note }) => {
        await handoff.mutateAsync({
          sourceRunId: p.sourceRunId,
          targetAgentId,
          ...(note ? { note } : {}),
        });
        toastSuccess('已交接');
      }}
    >
      {(f, { pending }) => {
        const fc = { control: f.control, disabled: pending };
        return (
          <>
            <SelectField
              {...fc}
              name="targetAgentId"
              label="目标智能体"
              placeholder="选择目标智能体"
              options={opts}
            />
            <TextareaField
              {...fc}
              name="note"
              label="备注"
              rows={4}
              placeholder="交接原因或需要对方优先处理的事项"
            />
          </>
        );
      }}
    </FormDialog>
  );
}

export function ChannelSettingsButton(p: {
  channel: ChannelDetail;
  businessId: string | null;
  role: ChannelRole | null;
  agents: AgentOpt[];
}): ReactNode {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const closeRef = useRef(() => setOpen(false));
  const { role } = p;
  if ((role !== 'owner' && role !== 'admin') || (p.channel.archivedAt !== null && !open))
    return null;
  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        <Settings aria-hidden="true" />
        频道设置
      </Button>
      <DetailInspector
        item={open ? p.channel : null}
        onClose={() => closeRef.current()}
        title="频道设置"
        size="md"
        closeDisabled={busy}
      >
        {(ch) => (
          <SettingsBody
            channel={ch}
            businessId={p.businessId}
            role={role}
            agents={p.agents}
            closeRef={closeRef}
            onBusy={setBusy}
            onDismiss={() => setOpen(false)}
          />
        )}
      </DetailInspector>
    </>
  );
}

function SettingsBody(p: {
  channel: ChannelDetail;
  businessId: string | null;
  role: ChannelRole;
  agents: AgentOpt[];
  closeRef: { current: () => void };
  onBusy: (v: boolean) => void;
  onDismiss: () => void;
}) {
  const { channel: ch } = p;
  const nav = useNavigate();
  const updCh = Q.useUpdateChannel(ch.id);
  const closeCh = Q.useCloseChannel(ch.id);
  const addMem = Q.useAddChannelMember(ch.id);
  const updMem = Q.useUpdateChannelMember(ch.id);
  const rmMem = Q.useRemoveChannelMember(ch.id);
  const bindAg = Q.useBindChannelAgent(ch.id);
  const updAg = Q.useUpdateChannelAgent(ch.id);
  const disAg = Q.useDisconnectChannelAgent(ch.id);
  const rmAg = Q.useRemoveChannelAgent(ch.id);
  const truncated = Q.useAgentsTruncated().data ?? false;
  const basic = useZodForm(channelUpdateSchema, {
    defaultValues: { name: ch.name, description: ch.description ?? '' },
  });
  const mForm = useZodForm(channelMemberInputSchema, {
    defaultValues: { businessId: '', role: 'member' },
  });
  const [draft, setDraft] = useState<Record<string, ChannelRole>>({});
  const [pick, setPick] = useState<string | null>(null);
  const [cfm, setCfm] = useState<ConfirmSpec | null>(null);

  const bBusy = updCh.isPending || basic.formState.isSubmitting;
  const aBusy = addMem.isPending || mForm.formState.isSubmitting;
  const pending = closeCh.isPending || bBusy || aBusy;
  const guard = useDraftGuard(
    basic.formState.isDirty || mForm.formState.isDirty,
    pending,
    p.onDismiss,
  );
  p.closeRef.current = guard.close;
  useEffect(() => p.onBusy(pending), [pending, p]);

  const roleOpts = p.role === 'owner' ? ROLE_OPTS : ROLE_OPTS.filter((o) => o.value !== 'owner');
  const agById = new Map(p.agents.map((a) => [a.id, a]));
  const bound = new Set(ch.agentBindings.map((b) => b.agentId));
  const bindable = p.agents.filter((a) => a.enabled && !bound.has(a.id));
  const ask =
    (
      title: string,
      description: string,
      confirmLabel: string,
      fn: () => Promise<unknown>,
      ok: string,
    ) =>
    () =>
      setCfm({
        title,
        description,
        confirmLabel,
        onConfirm: async () => {
          await fn();
          toastSuccess(ok);
        },
      });
  const trash = (label: string, disabled: boolean, onClick: () => void) => (
    <Button variant="ghost" size="icon-sm" aria-label={label} disabled={disabled} onClick={onClick}>
      <Trash2 aria-hidden="true" className="text-destructive" />
    </Button>
  );

  const saveBasic = basic.handleSubmit(async ({ name, description }) => {
    try {
      const saved = await updCh.mutateAsync({
        ...(name === undefined ? {} : { name }),
        description: description?.trim() || null,
      });
      toastSuccess('基本信息已保存');
      basic.reset({ name: saved.name, description: saved.description ?? '' });
    } catch (e) {
      toastError(e);
    }
  });
  const submitMem = mForm.handleSubmit(async (v) => {
    try {
      await addMem.mutateAsync(v);
      mForm.reset();
      toastSuccess('成员已添加');
    } catch (e) {
      toastError(e);
    }
  });
  const setRole = (m: ChannelMember, next: ChannelRole) => {
    if (next === m.role) return;
    const clear = () => setDraft(({ [m.businessId]: _, ...r }) => r);
    setDraft((c) => ({ ...c, [m.businessId]: next }));
    const done = (ok: boolean, e?: unknown) => {
      ok ? toastSuccess('成员角色已更新') : toastError(e);
      clear();
    };
    updMem.mutate(
      { businessId: m.businessId, role: next },
      { onSuccess: () => done(true), onError: (e) => done(false, e) },
    );
  };
  const bFc = { control: basic.control, disabled: bBusy };
  const mFc = { control: mForm.control, disabled: aBusy };
  const closeDesc = '关闭后历史仍可查看，但不能再发消息或触发智能体，进行中的运行会停止。';

  return (
    <>
      <InspectorSection title="基本信息" divided={false}>
        <form className="flex flex-col gap-3" noValidate onSubmit={saveBasic}>
          <FormField {...bFc} name="name" label="名称" required placeholder="例如：产品发布" />
          <TextareaField
            {...bFc}
            name="description"
            label="描述"
            placeholder="这个频道用来做什么"
          />
          <div className="flex justify-end">
            <Button
              type="submit"
              size="sm"
              disabled={bBusy || !basic.formState.isDirty}
              aria-busy={bBusy}
            >
              {bBusy ? '保存中…' : '保存'}
            </Button>
          </div>
        </form>
      </InspectorSection>

      <InspectorSection title="成员">
        <ul className="flex flex-col">
          {ch.members.map((m) => {
            const label = m.name ?? shortId(m.businessId);
            const self = p.businessId === null || m.businessId === p.businessId;
            const roleBusy = updMem.isPending && updMem.variables?.businessId === m.businessId;
            const onRm = ask(
              '移除成员？',
              `${label} 将不能再访问该频道，其进行中的运行会停止。`,
              '移除',
              () => rmMem.mutateAsync(m.businessId),
              '成员已移除',
            );
            return (
              <li key={m.businessId} className={ROW_CLS}>
                <span aria-hidden="true" className={INIT_CLS}>
                  {label.slice(0, 1).toUpperCase()}
                </span>
                <span className="min-w-0 flex-1 truncate text-sm text-fg" title={label}>
                  {label}
                </span>
                {!self && m.role !== 'owner' ? (
                  <S.Select
                    value={draft[m.businessId] ?? m.role}
                    onValueChange={(n) => n && setRole(m, n)}
                    items={roleOpts}
                    disabled={roleBusy}
                  >
                    <S.SelectTrigger size="sm" aria-label={`${label} 的角色`}>
                      <S.SelectValue />
                    </S.SelectTrigger>
                    <S.SelectContent>
                      <S.SelectGroup>
                        {roleOpts.map((o) => (
                          <S.SelectItem key={o.value} value={o.value}>
                            {o.label}
                          </S.SelectItem>
                        ))}
                      </S.SelectGroup>
                    </S.SelectContent>
                  </S.Select>
                ) : (
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {ROLE_LABEL[m.role]}
                  </span>
                )}
                {!self &&
                  (p.role === 'owner' || m.role !== 'owner') &&
                  trash(`移除 ${label}`, isBusy(rmMem, m.businessId), onRm)}
              </li>
            );
          })}
        </ul>
        {p.businessId !== null && (
          <form className="flex flex-col gap-3" noValidate onSubmit={submitMem}>
            <div className="flex flex-col gap-3 sm:flex-row">
              <FormField
                {...mFc}
                name="businessId"
                label="业务 ID"
                placeholder="biz_..."
                description="可从成员的账号详情中获取。"
                className="min-w-0 flex-1"
              />
              <SelectField
                {...mFc}
                name="role"
                label="角色"
                options={roleOpts}
                className="w-32 shrink-0"
              />
            </div>
            <div className="flex justify-end">
              <Button type="submit" size="sm" disabled={aBusy} aria-busy={aBusy}>
                {aBusy ? '添加中…' : '添加成员'}
              </Button>
            </div>
          </form>
        )}
      </InspectorSection>

      <InspectorSection title="智能体">
        <ul className="flex flex-col">
          {ch.agentBindings.map((b) => {
            const label = agById.get(b.agentId)?.name ?? shortId(b.agentId);
            const disBusy = isBusy(disAg, b.agentId);
            const swDisabled =
              b.status === 'disconnected' ||
              (updAg.isPending && updAg.variables?.agentId === b.agentId);
            const onDis = ask(
              '断开智能体？',
              `${label} 的活动运行会停止，之后不再响应频道消息。`,
              '断开',
              () => disAg.mutateAsync(b.agentId),
              '智能体已断开',
            );
            const onRm = ask(
              '移除智能体？',
              `${label} 将不再出现在该频道，其进行中的运行会停止。`,
              '移除',
              () => rmAg.mutateAsync(b.agentId),
              '智能体已移除',
            );
            const onWake = (c: boolean) =>
              updAg.mutate(
                { agentId: b.agentId, autoWakeOnAll: c },
                {
                  onSuccess: () =>
                    toastSuccess(`${c ? '已开启' : '已关闭'}「${label}」的 @all 响应`),
                  onError: toastError,
                },
              );
            return (
              <li key={b.agentId} className={ROW_CLS}>
                <AgentAvatar
                  agent={agById.get(b.agentId) ?? { name: label, description: '' }}
                  className="size-7"
                />
                <span className="min-w-0 flex-1 truncate text-sm text-fg" title={label}>
                  {label}
                </span>
                <Badge variant={b.status === 'active' ? 'default' : 'outline'}>
                  {b.status === 'active' ? '已启用' : '已断开'}
                </Badge>
                <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                  响应 @all
                  <Switch
                    size="sm"
                    checked={b.autoWakeOnAll}
                    disabled={swDisabled}
                    aria-label={`${label} 响应 @all`}
                    onCheckedChange={onWake}
                  />
                </span>
                {b.status !== 'disconnected' && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={disBusy}
                    aria-busy={disBusy}
                    aria-label={`断开 ${label}`}
                    onClick={onDis}
                  >
                    断开
                  </Button>
                )}
                {trash(`移除 ${label}`, isBusy(rmAg, b.agentId), onRm)}
              </li>
            );
          })}
        </ul>
        <p className="text-xs text-muted-foreground">
          开启「响应 @all」的智能体会被「通知全部」唤醒。
        </p>
        {bindable.length > 0 && (
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <AgentPicker
                triggerVariant="field"
                agent={bindable.find((a) => a.id === pick) ?? null}
                agentId={pick}
                agentOptions={bindable.map((a) => ({ value: a.id, label: a.name, agent: a }))}
                onSwitchAgent={setPick}
                placeholder="选择智能体"
                triggerAriaLabel="选择要绑定的智能体"
                disabled={bindAg.isPending}
                triggerClassName="w-full"
                truncated={truncated}
              />
            </div>
            <Button
              size="sm"
              disabled={!pick || bindAg.isPending}
              aria-busy={bindAg.isPending}
              onClick={() =>
                pick &&
                bindAg.mutate(
                  { agentId: pick },
                  {
                    onSuccess: () => {
                      setPick(null);
                      toastSuccess('智能体已绑定');
                    },
                    onError: toastError,
                  },
                )
              }
            >
              <Plus aria-hidden="true" />
              绑定智能体
            </Button>
          </div>
        )}
      </InspectorSection>

      {p.role === 'owner' && (
        <InspectorSection title="关闭频道">
          <div className="flex items-center justify-between gap-4">
            <p className="text-sm text-muted-foreground">{closeDesc}</p>
            <Button
              variant="destructive"
              onClick={ask(
                '关闭频道？',
                closeDesc,
                '关闭频道',
                async () => {
                  await closeCh.mutateAsync();
                  guard.finish();
                  void nav({ to: '/channels', ignoreBlocker: true });
                },
                '频道已关闭',
              )}
            >
              关闭频道
            </Button>
          </div>
        </InspectorSection>
      )}

      <ConfirmDialog
        open={cfm !== null}
        onClose={() => setCfm(null)}
        title={cfm?.title ?? ''}
        description={cfm?.description ?? ''}
        confirmLabel={cfm?.confirmLabel ?? '确认'}
        onConfirm={async () => {
          await cfm?.onConfirm();
        }}
      />
      <DraftGuardDialogs guard={guard} draft="频道设置草稿会丢失。" pending={pending} />
    </>
  );
}
