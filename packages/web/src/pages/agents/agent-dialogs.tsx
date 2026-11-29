import type { AgentSummary } from '@agentport/shared';
import { Calendar } from 'lucide-react';
import { useRef, useState } from 'react';
import { AgentAvatar } from '../../components/agent/agent-avatar.js';
import {
  FormDialog,
  type FormDialogControls,
  FormField,
  SelectInput,
} from '../../components/form-fields.js';
import { useEntitySnapshot } from '../../components/list-scaffold.js';
import { Button } from '../../components/ui/button.js';
import { Dialog, DialogClose, DialogContent, DialogTitle } from '../../components/ui/dialog.js';
import { FieldGroup } from '../../components/ui/field.js';
import {
  ScrollArea,
  ScrollAreaContent,
  ScrollAreaScrollbar,
  ScrollAreaThumb,
  ScrollAreaViewport,
} from '../../components/ui/scroll-area.js';
import { cn } from '../../lib/cn.js';
import { badgeCreatedAt } from '../../lib/format.js';

export function ImportAgentDialog({
  file,
  environments,
  environmentsError,
  finalFocus,
  onClose,
  onImport,
}: {
  file: File;
  environments: Array<{ id: string; name: string }>;
  environmentsError: boolean;
  finalFocus: () => HTMLElement | null;
  onClose: () => void;
  onImport: (runtimeEnvironmentId: string | undefined) => void;
}) {
  const [environmentId, setEnvironmentId] = useState('match');
  const submittedRef = useRef<string | undefined | null>(null);
  const controlsRef = useRef<FormDialogControls | null>(null);
  const options = [
    { value: 'match', label: '按包中名称匹配' },
    ...environments.map((environment) => ({ value: environment.id, label: environment.name })),
  ];

  return (
    <FormDialog
      size="sm"
      title="导入专家包"
      description={file.name}
      finalFocus={finalFocus}
      submitLabel="导入"
      onClose={() => {
        const picked = submittedRef.current;
        if (picked !== null) onImport(picked);
        else onClose();
      }}
      onSubmit={() => {
        submittedRef.current = environmentId === 'match' ? undefined : environmentId;
        controlsRef.current?.finish();
      }}
    >
      {(controls) => {
        controlsRef.current = controls;
        return (
          <FieldGroup>
            <FormField
              label="目标运行环境"
              htmlFor="agent-import-environment"
              error={
                environmentsError ? '运行环境列表没有加载出来，只能按包中名称匹配。' : undefined
              }
            >
              <SelectInput
                id="agent-import-environment"
                value={environmentId}
                options={options}
                onValueChange={setEnvironmentId}
              />
            </FormField>
          </FieldGroup>
        );
      }}
    </FormDialog>
  );
}

const BADGE_DOTS = ['d1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7', 'd8', 'd9'] as const;

export function EmployeeBadgeDialog({
  agent,
  onClose,
  finalFocus,
}: {
  agent: AgentSummary | null;
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
}) {
  const snapshot = useEntitySnapshot(agent);
  const current = agent ?? snapshot;

  return (
    <Dialog open={agent !== null} onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogContent
        variant="bare"
        showCloseButton={false}
        finalFocus={finalFocus}
        className="pointer-events-none top-0 left-1/2 flex h-[100dvh] max-h-none w-[calc(100vw-32px)] max-w-[520px] origin-top -translate-x-1/2 translate-y-0 flex-col overflow-hidden sm:max-w-[520px]"
      >
        <DialogTitle className="sr-only">
          {current ? `${current.name} 的工牌` : '数字员工工牌'}
        </DialogTitle>
        <DialogClose
          render={
            <Button
              variant="outline"
              size="sm"
              className="pointer-events-auto absolute right-4 top-4 z-20"
            />
          }
        >
          关闭
        </DialogClose>
        <div className="pointer-events-none flex min-h-0 w-full flex-1 flex-col items-center overscroll-contain">
          {current ? <AgentEmployeeBadge agent={current} /> : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function AgentEmployeeBadge({ agent }: { agent: AgentSummary }) {
  const role = agent.role?.trim() || '通用助手';
  const createdAt = badgeCreatedAt(agent.createdAt);
  return (
    <div className="badge-swing pointer-events-none flex h-full w-full flex-col items-center">
      <div aria-hidden="true" className="flex shrink-0 flex-col items-center">
        <div className="flex h-[22vh] min-h-24 w-24 flex-col items-center rounded-b-xl bg-badge-accent pt-4">
          <span className="text-xs font-semibold tracking-badge-lanyard text-primary-foreground/95 [writing-mode:vertical-rl]">
            PACE
          </span>
        </div>
        <svg
          viewBox="0 0 64 44"
          className="relative z-10 -mt-1 h-11 w-16 text-line-strong"
          fill="none"
          aria-hidden="true"
        >
          <circle cx="32" cy="12" r="9" stroke="currentColor" strokeWidth="5" />
          <rect
            x="18"
            y="20"
            width="28"
            height="16"
            rx="5"
            fill="var(--color-surface)"
            stroke="currentColor"
            strokeWidth="3"
          />
          <path d="M25 28 H39" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
        </svg>
      </div>
      <ScrollArea className="pointer-events-auto min-h-0 w-full flex-1">
        <ScrollAreaViewport
          role="region"
          aria-label="工牌内容"
          tabIndex={0}
          className="overscroll-contain"
        >
          <ScrollAreaContent>
            <div className="flex items-start justify-center px-6 pt-1.5 pb-8">
              <div className="relative z-0 flex min-h-[480px] w-full max-w-[360px] flex-col gap-5 rounded-3xl border border-line bg-surface p-6 shadow-sm">
                <div
                  aria-hidden="true"
                  className="absolute -top-1.5 left-1/2 h-3 w-24 -translate-x-1/2 rounded-full border border-line bg-sunken"
                />
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2 text-fg">
                    <img src="/brand/pace-mark.svg" alt="" aria-hidden="true" className="size-6" />
                    <span className="text-sm font-semibold tracking-badge-brand">PACE</span>
                  </div>
                  <div className="flex items-center gap-3">
                    <div aria-hidden="true" className="grid grid-cols-3 gap-1.5">
                      {BADGE_DOTS.map((key) => (
                        <span key={key} className="size-1 rounded-full bg-badge-accent/35" />
                      ))}
                    </div>
                    <span className="text-xs text-muted-foreground">数字员工</span>
                  </div>
                </div>
                <div className="flex flex-col gap-1.5">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                    <span>工号</span>
                    <span className="min-w-0 font-mono break-all text-fg">{agent.id}</span>
                    <span aria-hidden="true" className="text-line-strong">
                      ·
                    </span>
                    <span className="sr-only">状态：</span>
                    <span
                      className={cn(
                        'inline-flex items-center gap-1.5',
                        agent.enabled ? 'text-badge-accent' : 'text-muted-foreground',
                      )}
                    >
                      <span
                        aria-hidden="true"
                        className={cn(
                          'size-1.5 rounded-full',
                          agent.enabled ? 'bg-badge-accent' : 'bg-subtle',
                        )}
                      />
                      {agent.enabled ? '在职' : '已停用'}
                    </span>
                  </div>
                  <div aria-hidden="true" className="h-0.5 w-8 rounded-full bg-badge-accent" />
                </div>
                <div className="flex items-start justify-between gap-4">
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <div className="text-3xl font-semibold tracking-tight break-words text-fg [overflow-wrap:anywhere]">
                      {agent.name}
                    </div>
                    <p className="text-base break-words text-muted-foreground [overflow-wrap:anywhere]">
                      <span className="sr-only">角色：</span>
                      {role}
                    </p>
                  </div>
                  <AgentAvatar agent={agent} variant="badge" className="size-24" />
                </div>
                <div className="rounded-dialog bg-badge-accent-soft p-4">
                  <div className="text-sm font-medium text-badge-accent">职责简介</div>
                  <p className="mt-1.5 text-base break-words whitespace-pre-wrap text-fg [overflow-wrap:anywhere]">
                    <span className="sr-only">介绍：</span>
                    {agent.description.trim() || '未填写介绍'}
                  </p>
                </div>
                <dl className="flex flex-col text-base">
                  <div className="flex items-center justify-between gap-4 border-t border-line py-3">
                    <dt className="inline-flex items-center gap-2 text-muted-foreground">
                      <Calendar aria-hidden="true" className="text-badge-accent" />
                      入职日期
                    </dt>
                    <dd className="min-w-0 text-right break-words text-fg">
                      {createdAt.iso ? (
                        <time dateTime={createdAt.iso} title={createdAt.iso}>
                          {createdAt.label}
                        </time>
                      ) : (
                        createdAt.label
                      )}
                    </dd>
                  </div>
                </dl>
                <div className="mt-auto flex flex-col gap-1 border-t border-line pt-4">
                  <p className="text-xs text-muted-foreground">
                    本工牌信息同步自智能体定义，随身份信息更新。
                  </p>
                  <span className="font-mono text-2xs break-all text-muted-foreground">
                    {agent.id}
                  </span>
                </div>
              </div>
            </div>
          </ScrollAreaContent>
        </ScrollAreaViewport>
        <ScrollAreaScrollbar orientation="vertical">
          <ScrollAreaThumb />
        </ScrollAreaScrollbar>
      </ScrollArea>
    </div>
  );
}
