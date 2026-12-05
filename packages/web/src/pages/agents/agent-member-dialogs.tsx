import { type ReactNode, useState } from 'react';
import { DialogShell } from '../../components/dialog-shell.js';
import { SearchInput } from '../../components/search-input.js';
import { ErrorState, LoadingState } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import { Checkbox } from '../../components/ui/checkbox.js';
import { Dialog } from '../../components/ui/dialog.js';
import { RadioGroup, RadioGroupItem } from '../../components/ui/radio-group.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
import {
  useAgentMembers,
  useDeleteAgentMember,
  useIdentities,
  useSetAgentMember,
  useTransferAgent,
} from '../../lib/queries.js';
import { toast, toastError, toastSuccess } from '../../lib/toast.js';
import { useDebouncedValue } from '../../lib/use-debounced-value.js';

type IdentityItem = { businessId: string; name: string; accountActive: boolean };

const IdentityMeta = ({ item }: { item: IdentityItem }) => (
  <span className="min-w-0 flex-1">
    <span className="block truncate">{item.name || item.businessId}</span>
    <span className="block truncate font-mono text-xs text-muted-foreground">
      {item.businessId}
      {item.accountActive ? '' : ' · 离线'}
    </span>
  </span>
);

function IdentitySearchBox({
  agentId,
  label,
  renderItems,
}: {
  agentId: string;
  label: string;
  renderItems: (items: IdentityItem[]) => ReactNode;
}) {
  const [query, setQuery] = useState('');
  const settled = useDebouncedValue(query.trim(), 300);
  const identities = useIdentities(agentId, { q: settled, limit: 20 });
  const items = identities.data?.items ?? [];
  return (
    <>
      <SearchInput
        label={label}
        placeholder="搜索业务 ID 或姓名…"
        value={query}
        onChange={setQuery}
      />
      {identities.isPending && settled.length > 0 && <LoadingState rows={2} />}
      {identities.isError && (
        <ErrorState error={identities.error} onRetry={() => void identities.refetch()} />
      )}
      {items.length > 0 && renderItems(items)}
    </>
  );
}

export function AgentMembersDialog({
  agentId,
  agentName,
  onClose: onClosed,
}: {
  agentId: string;
  agentName: string;
  onClose: () => void;
}) {
  const dialog = useDialogClose(onClosed);
  const members = useAgentMembers(agentId);
  const setMember = useSetAgentMember();
  const removeMember = useDeleteAgentMember();
  const existing = new Set((members.data?.members ?? []).map((m) => m.businessId));

  return (
    <Dialog
      open={dialog.open}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
      onOpenChange={(next) => !next && dialog.close()}
    >
      <DialogShell
        title={`管理「${agentName}」的成员`}
        description="成员可使用或维护该专家；范围仍由成员所属角色的授权决定。"
        className="max-w-xl sm:max-w-xl"
      >
        <div className="flex flex-col gap-5">
          <div className="flex flex-col gap-1 text-sm">
            <span className="text-muted-foreground">负责人</span>
            <span className="font-mono text-xs">{members.data?.ownerBusinessId ?? '—'}</span>
          </div>
          <div className="flex flex-col gap-2">
            <h3 className="text-sm font-medium">成员</h3>
            {members.isPending && <LoadingState rows={2} />}
            {members.isError && (
              <ErrorState error={members.error} onRetry={() => void members.refetch()} />
            )}
            {members.data?.members.length === 0 && (
              <p className="text-sm text-muted-foreground">还没有成员。</p>
            )}
            {members.data && members.data.members.length > 0 && (
              <ul aria-label="已有成员列表" className="m-0 list-none p-0">
                {members.data.members.map((m) => {
                  const label = m.name || m.businessId;
                  return (
                    <li
                      key={m.businessId}
                      className="flex flex-wrap items-center gap-x-4 gap-y-2 border-y py-2 text-sm"
                    >
                      <IdentityMeta item={m} />
                      {(['canUse', 'canMaintain'] as const).map((key) => {
                        const id = `agent-member-${m.businessId}-${key === 'canUse' ? 'use' : 'maintain'}`;
                        return (
                          <label key={key} htmlFor={id} className="flex items-center gap-1.5">
                            <Checkbox
                              id={id}
                              checked={m[key]}
                              disabled={setMember.isPending}
                              onCheckedChange={(checked) =>
                                setMember.mutate(
                                  {
                                    agentId,
                                    businessId: m.businessId,
                                    canUse: m.canUse,
                                    canMaintain: m.canMaintain,
                                    [key]: Boolean(checked),
                                  },
                                  { onError: toastError },
                                )
                              }
                            />
                            {key === 'canUse' ? '可使用' : '可维护'}
                          </label>
                        );
                      })}
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={removeMember.isPending}
                        aria-label={`移除成员 ${label}`}
                        data-agent-confirm={`从「${agentName}」移除成员 ${label}`}
                        onClick={() =>
                          removeMember.mutate(
                            { agentId, businessId: m.businessId },
                            {
                              onSuccess: () =>
                                toast.success(`已移除成员 ${label}`, {
                                  duration: 6000,
                                  action: {
                                    label: '撤销',
                                    onAction: async () => {
                                      try {
                                        await setMember.mutateAsync({
                                          agentId,
                                          businessId: m.businessId,
                                          canUse: m.canUse,
                                          canMaintain: m.canMaintain,
                                        });
                                      } catch (e) {
                                        toastError(e);
                                        throw e;
                                      }
                                    },
                                  },
                                }),
                              onError: toastError,
                            },
                          )
                        }
                      >
                        <span className="text-danger">移除</span>
                      </Button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          <div className="flex flex-col gap-2 border-t pt-4">
            <h3 className="text-sm font-medium">添加成员</h3>
            <IdentitySearchBox
              agentId={agentId}
              label="搜索可添加的人员"
              renderItems={(items) => (
                <ul aria-label="可添加人员列表" className="m-0 list-none p-0">
                  {items.map((c) => {
                    const label = c.name || c.businessId;
                    const isMember = existing.has(c.businessId);
                    return (
                      <li
                        key={c.businessId}
                        className="flex flex-wrap items-center gap-2 border-y py-2 text-sm"
                      >
                        <IdentityMeta item={c} />
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={isMember || setMember.isPending}
                          aria-label={isMember ? `${label} 已是成员` : `添加成员 ${label}`}
                          onClick={() =>
                            setMember.mutate(
                              {
                                agentId,
                                businessId: c.businessId,
                                canUse: true,
                                canMaintain: false,
                              },
                              {
                                onSuccess: () => toastSuccess(`已添加 ${c.name}`),
                                onError: toastError,
                              },
                            )
                          }
                        >
                          {isMember ? '已是成员' : '添加'}
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              )}
            />
          </div>
        </div>
      </DialogShell>
    </Dialog>
  );
}

export function TransferAgentDialog({
  agentId,
  agentName,
  currentOwner,
  onClose: onClosed,
}: {
  agentId: string;
  agentName: string;
  currentOwner: string;
  onClose: () => void;
}) {
  const dialog = useDialogClose(onClosed);
  const transfer = useTransferAgent();
  const [target, setTarget] = useState<string | null>(null);

  return (
    <Dialog
      open={dialog.open}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
      onOpenChange={(next) => !next && dialog.close()}
    >
      <DialogShell
        title={`转交「${agentName}」`}
        description="新负责人必须是活跃账户并具备创建专家的权限；原负责人不会自动保留成员权限。"
        className="max-w-lg sm:max-w-lg"
        closeDisabled={transfer.isPending}
      >
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-1 text-sm">
            <span className="text-muted-foreground">当前负责人</span>
            <span className="font-mono text-xs">{currentOwner || '—'}</span>
          </div>
          <IdentitySearchBox
            agentId={agentId}
            label="搜索新负责人"
            renderItems={(items) => (
              <RadioGroup
                aria-label="选择新负责人"
                value={target}
                onValueChange={setTarget}
                gap="none"
              >
                {items.map((c) => (
                  <label
                    key={c.businessId}
                    htmlFor={`agent-transfer-target-${c.businessId}`}
                    className="flex cursor-pointer items-center gap-2 border-y py-2 text-sm"
                  >
                    <RadioGroupItem
                      id={`agent-transfer-target-${c.businessId}`}
                      value={c.businessId}
                    />
                    <IdentityMeta item={c} />
                  </label>
                ))}
              </RadioGroup>
            )}
          />
          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={transfer.isPending}
              onClick={dialog.close}
            >
              取消
            </Button>
            <Button
              disabled={target === null || target === currentOwner || transfer.isPending}
              aria-busy={transfer.isPending}
              data-agent-confirm={`将「${agentName}」的所有权转交给选定负责人，原负责人不会自动保留成员权限`}
              onClick={() =>
                target &&
                transfer.mutate(
                  { agentId, ownerBusinessId: target },
                  {
                    onSuccess: () => {
                      toastSuccess('负责人已转交');
                      dialog.close();
                    },
                    onError: toastError,
                  },
                )
              }
            >
              {transfer.isPending ? '正在转交…' : '转交'}
            </Button>
          </div>
        </div>
      </DialogShell>
    </Dialog>
  );
}
