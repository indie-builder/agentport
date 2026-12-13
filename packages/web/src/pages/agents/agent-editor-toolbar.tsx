import type { Agent, PermissionId } from '@agentport/shared';
import { Check, Copy, Download, History, Play, PowerOff, Rocket, Trash2 } from 'lucide-react';
import type { RefObject } from 'react';

import { PageTopbar } from '../../components/page.js';
import { Button } from '../../components/ui/button.js';
import { Switch } from '../../components/ui/switch.js';
import { Tabs, TabsList, TabsTrigger } from '../../components/ui/tabs.js';
import { api } from '../../lib/api.js';
import { downloadBlob } from '../../lib/browser-files.js';
import { cn } from '../../lib/cn.js';
import { toast, toastError } from '../../lib/toast.js';
import { ActionMenu, CompactSelect } from './create-agent-dialog.js';
import type * as Sh from './shared.js';

export function AgentEditorToolbar(p: {
  full: Agent | null;
  tab: Sh.TabId;
  optimisticTab: Sh.TabId;
  availableTabs: ReadonlyArray<{ id: Sh.TabId; label: string }>;
  locked: boolean;
  pending: boolean;
  dirty: boolean;
  childDirty: boolean;
  guarded: boolean;
  canSave: boolean;
  allowedInvalid: boolean;
  enabledVal: boolean;
  exporting: boolean;
  trialOpen: boolean;
  dupTriggerRef: RefObject<HTMLButtonElement | null>;
  allow: (id: PermissionId) => boolean;
  onTabChange: (next: Sh.TabId, details?: { cancel: () => void }) => void;
  onToggleEnabled: (enabled: boolean) => void;
  onFocusAllowedTools: () => void;
  onCancelChanges: () => void;
  onSave: () => void;
  onToggleTrial: () => void;
  onOpenOverlay: (overlay: 'publish' | 'history' | 'duplicate' | 'offline') => void;
  onPreparePublish: () => void;
  onExportChange: (exporting: boolean) => void;
  onDeleteRequest: () => void;
}) {
  const { full } = p;
  return (
    <PageTopbar>
      <div className={cn('flex min-w-0 flex-wrap items-center gap-3', full && 'border-b pb-3')}>
        <Tabs
          value={p.optimisticTab}
          onValueChange={(n, d) => p.onTabChange(n as Sh.TabId, d)}
          className={full ? 'hidden min-w-0 md:flex' : undefined}
        >
          <TabsList variant="line" aria-label={full ? '配置任务' : '专家任务'}>
            {p.availableTabs.map((i) => (
              <TabsTrigger key={i.id} value={i.id} disabled={p.locked}>
                {i.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        {full && (
          <CompactSelect
            value={p.optimisticTab}
            disabled={p.locked}
            ariaLabel="配置任务"
            className="w-full md:hidden"
            options={p.availableTabs.map((i) => ({ value: i.id, label: i.label }))}
            onValueChange={(n, d) => p.onTabChange(n as Sh.TabId, d)}
          />
        )}
        {full && p.tab === 'config' && (
          <div className="ml-auto flex min-w-0 flex-wrap items-center gap-2">
            <label
              data-disabled={p.pending}
              htmlFor="agent-enabled"
              className="-ml-1 inline-flex items-center gap-2 rounded-item p-1 text-sm text-muted-foreground transition-colors duration-150 ease-out-soft hover:bg-hover hover:text-fg"
            >
              <Switch
                disabled={p.pending || !p.allow('agents.enable')}
                id="agent-enabled"
                checked={p.enabledVal}
                onCheckedChange={p.onToggleEnabled}
                aria-label="启用专家"
                title={p.enabledVal ? '已启用，点击停用' : '已停用，点击启用'}
              />
              {p.enabledVal ? '已启用' : '已停用'}
            </label>
            <div className="flex min-w-0 flex-wrap items-center gap-2 [&>:last-child[data-variant=ghost][data-size=icon]]:-mr-2">
              {p.dirty && (
                <span className="mr-1 inline-flex items-center gap-1.5 text-xs text-warning">
                  <span className="size-1.5 rounded-full bg-warning" aria-hidden="true" /> 未保存
                </span>
              )}
              {p.allowedInvalid && (
                <span className="mr-1 flex items-center gap-1.5 text-sm text-danger">
                  <span id="agent-save-hint" role="alert">
                    「权限」里的自定义工具格式无效
                  </span>
                  <Button type="button" variant="link" size="xs" onClick={p.onFocusAllowedTools}>
                    去修正
                  </Button>
                </span>
              )}
              {p.dirty && (
                <Button variant="outline" disabled={p.pending} onClick={p.onCancelChanges}>
                  取消
                </Button>
              )}
              <Button
                disabled={!p.dirty || p.pending || p.allowedInvalid || !p.canSave}
                aria-busy={p.pending}
                aria-describedby={p.allowedInvalid ? 'agent-save-hint' : undefined}
                title={p.dirty ? '保存草稿 (⌘S)' : '已保存 (⌘S)'}
                onClick={p.onSave}
              >
                {p.pending ? (
                  '保存中…'
                ) : p.dirty ? (
                  '保存草稿'
                ) : (
                  <>
                    <Check data-icon="inline-start" /> 已保存
                  </>
                )}
              </Button>
              {p.allow('agents.config.update') && p.allow('agents.use') && (
                <Button
                  variant={p.trialOpen ? 'secondary' : 'outline'}
                  disabled={p.pending}
                  aria-pressed={p.trialOpen}
                  onClick={p.onToggleTrial}
                >
                  <Play /> 试跑
                </Button>
              )}
              {p.allow('agents.publish') && (
                <Button
                  disabled={p.pending || p.allowedInvalid || p.childDirty || (p.dirty && !p.canSave)}
                  title={
                    p.childDirty
                      ? '先保存当前子面板修改再发布'
                      : p.dirty && !p.canSave
                        ? '当前修改缺少保存权限'
                        : p.dirty
                          ? '静默保存当前草稿并打开发布确认'
                          : undefined
                  }
                  onClick={p.onPreparePublish}
                >
                  <Rocket /> {p.dirty && p.canSave && !p.childDirty ? '保存并发布' : '发布'}
                </Button>
              )}
              {p.allow('agents.versions.read') && (
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="版本历史"
                  title="配置版本历史"
                  disabled={p.pending}
                  onClick={() => p.onOpenOverlay('history')}
                >
                  <History />
                </Button>
              )}
              <ActionMenu
                triggerRef={p.dupTriggerRef}
                disabled={p.pending}
                contentClassName="w-40"
                items={[
                  p.allow('agents.clone') && {
                    label: '克隆专家',
                    icon: Copy,
                    disabled: p.pending || p.dirty,
                    onSelect: () => p.onOpenOverlay('duplicate'),
                  },
                  p.allow('agents.export') && {
                    label: p.exporting ? '导出中…' : '导出 ZIP',
                    icon: Download,
                    disabled: p.exporting,
                    onSelect: async () => {
                      p.onExportChange(true);
                      try {
                        downloadBlob(
                          await api.exportAgent(full.id, undefined, (ws) => ws.forEach((w) => toast.warning(w))),
                          `${full.slug}.zip`,
                        );
                      } catch (e) {
                        toastError(e);
                      } finally {
                        p.onExportChange(false);
                      }
                    },
                  },
                  p.allow('agents.enable') &&
                    full.enabled && {
                      label: '下线专家',
                      icon: PowerOff,
                      disabled: p.pending || p.guarded,
                      onSelect: () => p.onOpenOverlay('offline'),
                    },
                  p.allow('agents.delete') && {
                    label: '删除专家',
                    icon: Trash2,
                    danger: true,
                    disabled: p.pending,
                    onSelect: p.onDeleteRequest,
                  },
                ]}
              />
            </div>
          </div>
        )}
      </div>
    </PageTopbar>
  );
}
