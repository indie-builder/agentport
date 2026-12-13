import type { Agent, PermissionId } from '@agentport/shared';
import type { ReactNode, RefObject } from 'react';

import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { DetailInspector } from '../../components/detail-inspector.js';
import { LineDiff } from '../../components/line-diff.js';
import { LoadingState } from '../../components/states.js';
import { Field, FieldError, FieldLabel } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { defined } from '../../components/ui/part-class.js';
import { errorMessage } from '../../lib/api.js';
import type { useFormBlocker } from '../../lib/form.js';
import { useAgentVersion } from '../../lib/queries.js';
import { formatAgentDiffSnapshot } from './agent-templates.js';
import { DuplicateAgentDialog } from './create-agent-dialog.js';
import { VersionHistory } from './version-history.js';

export type EditorOverlay = null | 'reload' | 'cancel' | 'history' | 'duplicate' | 'publish' | 'offline';

function PublishDraftDiff({ agent, canReadVersions }: { agent: Agent; canReadVersions: boolean }) {
  const version = agent.publishedVersion ?? 0;
  const online = useAgentVersion(agent.id, version, canReadVersions && version > 0);
  if (agent.publishedVersion === null) {
    return (
      <p className="rounded-item border border-line bg-sunken px-3 py-2 text-xs text-muted-foreground">
        首次发布：将直接创建线上 v1 版本。
      </p>
    );
  }
  if (!canReadVersions) return null;
  if (online.isPending) return <LoadingState rows={2} />;
  if (online.isError || !online.data) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs font-medium text-muted-foreground">
        变更对比（线上 v{agent.publishedVersion} → 当前草稿）
      </span>
      <LineDiff
        before={formatAgentDiffSnapshot(online.data.snapshot)}
        after={formatAgentDiffSnapshot(agent)}
        emptyLabel="与当前线上版本一致（无文本配置差异）"
      />
    </div>
  );
}

type ConfirmSpec = {
  title: string;
  desc: string;
  label: string;
  tone?: 'default' | 'danger';
  disabled: boolean;
  contentClassName?: string;
  onClose: () => void;
  onConfirm: () => Promise<void>;
  onError?: (e: unknown) => void;
  extra?: ReactNode;
};

export function AgentEditorOverlays(p: {
  full: Agent | null;
  overlay: EditorOverlay;
  blocker: ReturnType<typeof useFormBlocker>;
  locked: boolean;
  pending: boolean;
  dirty: boolean;
  childDirty: boolean;
  publishPending: boolean;
  offlinePending: boolean;
  publishNote: string;
  reloadError: string | null;
  dupTriggerRef: RefObject<HTMLButtonElement | null>;
  allow: (id: PermissionId) => boolean;
  onPublishNoteChange: (note: string) => void;
  onCloseOverlay: (busy?: boolean) => void;
  onClearOverlay: () => void;
  onReloadError: (msg: string) => void;
  onConfirmReload: () => Promise<void>;
  onConfirmDiscard: () => void;
  onConfirmPublish: () => Promise<void>;
  onConfirmOffline: () => Promise<void>;
  onRollingBackChange: (rollingBack: boolean) => void;
  onRolledBack: (next: Agent) => void;
}) {
  const { full, overlay, blocker, locked, pending, childDirty } = p;
  const blockedTab = blocker.status === 'blocked' && blocker.current?.pathname === blocker.next?.pathname;

  const confirmSpec: ConfirmSpec | null =
    blocker.status === 'blocked'
      ? {
          title:
            locked || (blockedTab && !childDirty)
              ? '当前操作尚未完成'
              : blockedTab
                ? '放弃未保存的修改并切换？'
                : '放弃未保存的更改？',
          desc: blockedTab
            ? childDirty
              ? `当前记忆、规则或输出风格还有未保存的内容，切换任务后会丢失。${full ? '配置草稿会保留。' : ''}`
              : '当前请求还在进行，请等待完成后再切换任务。'
            : full
              ? `「${full.name}」还有未保存的修改，离开后会丢失。可以先取消、保存后再离开。`
              : '当前专家的记忆、规则或输出风格还有未保存的修改，离开后会丢失。',
          label: blockedTab && childDirty ? '放弃并切换' : '放弃并离开',
          disabled: locked,
          onClose: () => blocker.reset?.(),
          onConfirm: async () => {
            if (!locked) blocker.proceed();
          },
        }
      : overlay === 'reload'
        ? {
            title: '放弃草稿并加载最新配置？',
            desc: '当前未保存的更改会丢失。加载失败时会保留当前草稿。',
            label: '放弃并加载',
            disabled: pending,
            onClose: () => p.onCloseOverlay(),
            onError: (e) => p.onReloadError(errorMessage(e)),
            extra: p.reloadError ? <FieldError>{p.reloadError}</FieldError> : null,
            onConfirm: p.onConfirmReload,
          }
        : overlay === 'cancel'
          ? {
              title: '放弃未保存的修改？',
              desc: '当前未保存的更改会丢失，配置将恢复到上次保存的状态。',
              label: '放弃修改',
              disabled: pending,
              onClose: () => p.onCloseOverlay(),
              onConfirm: async () => {
                p.onConfirmDiscard();
                p.onClearOverlay();
              },
            }
          : overlay === 'publish' && full
            ? {
                title: `发布专家「${full.name}」`,
                desc: full.hasDraft
                  ? '当前草稿会生成新的线上版本并启用该专家；已保存的配置会原样发布。'
                  : '当前配置会生成新的线上版本并启用该专家。',
                label: '发布',
                tone: 'default',
                disabled: p.publishPending,
                contentClassName: 'max-w-2xl sm:max-w-2xl',
                onClose: () => p.onCloseOverlay(p.publishPending),
                extra: (
                  <div className="flex flex-col gap-3">
                    <PublishDraftDiff agent={full} canReadVersions={p.allow('agents.versions.read')} />
                    <Field className="gap-1.5" data-disabled={pending || p.publishPending}>
                      <FieldLabel htmlFor="agent-publish-note">发布说明（可选）</FieldLabel>
                      <Input
                        id="agent-publish-note"
                        disabled={pending || p.publishPending}
                        value={p.publishNote}
                        maxLength={200}
                        onChange={(e) => p.onPublishNoteChange(e.target.value)}
                        placeholder="例如：调整系统提示词、绑定新技能"
                      />
                    </Field>
                  </div>
                ),
                onConfirm: p.onConfirmPublish,
              }
            : overlay === 'offline' && full
              ? {
                  title: `下线专家「${full.name}」`,
                  desc: '下线后线上不再接受新的对话、频道与定时任务；已发布版本会保留，再次发布即可恢复。',
                  label: '下线',
                  tone: 'default',
                  disabled: p.offlinePending,
                  onClose: () => p.onCloseOverlay(p.offlinePending),
                  onConfirm: p.onConfirmOffline,
                }
              : null;

  return (
    <>
      <ConfirmDialog
        open={confirmSpec !== null}
        onClose={() => confirmSpec?.onClose()}
        title={confirmSpec?.title ?? ''}
        description={confirmSpec?.desc ?? ''}
        {...defined({
          confirmLabel: confirmSpec?.label,
          tone: confirmSpec?.tone,
          confirmDisabled: confirmSpec?.disabled,
          contentClassName: confirmSpec?.contentClassName,
          onError: confirmSpec?.onError,
        })}
        onConfirm={async () => {
          await confirmSpec?.onConfirm();
        }}
      >
        {confirmSpec?.extra}
      </ConfirmDialog>
      {full && (
        <DetailInspector
          item={overlay === 'history' ? full : null}
          onClose={() => !pending && p.onClearOverlay()}
          title="版本历史"
          description="每次保存生成一份快照。回滚会恢复完整定义、生成新版本并设为线上。"
          closeDisabled={pending}
        >
          {(cur) => (
            <VersionHistory
              agentId={cur.id}
              current={cur}
              active={overlay === 'history'}
              saving={pending}
              dirty={p.dirty}
              canRestore={p.allow('agents.versions.restore') && p.allow('agents.publish')}
              canEvaluate={p.allow('eval.execute')}
              onPendingChange={p.onRollingBackChange}
              onRolledBack={p.onRolledBack}
            />
          )}
        </DetailInspector>
      )}
      {full && overlay === 'duplicate' && (
        <DuplicateAgentDialog
          agent={full}
          onClose={p.onClearOverlay}
          getReturnFocus={() => (p.dupTriggerRef.current?.isConnected ? p.dupTriggerRef.current : null)}
        />
      )}
    </>
  );
}
