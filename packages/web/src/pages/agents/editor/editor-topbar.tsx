import {
  Check,
  Copy,
  Download,
  EllipsisVertical,
  History,
  Play,
  PowerOff,
  Rocket,
  Trash2,
} from 'lucide-react';
import type { RefObject } from 'react';
import { PageTopbar } from '../../../components/page.js';
import { Button } from '../../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../../components/ui/dropdown-menu.js';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../../components/ui/select.js';
import { Switch } from '../../../components/ui/switch.js';
import { Tabs, TabsList, TabsTrigger } from '../../../components/ui/tabs.js';
import type { TabId } from '../shared.js';
import type { EditorModal } from './editor-dialogs.js';

export function AgentEditorTopbar({
  availableTabs,
  optimisticTab,
  tab,
  locked,
  pending,
  dirty,
  guarded,
  exporting,
  agentEnabled,
  enabledValue,
  onEnabledChange,
  canEnable,
  canSave,
  canUpdateConfig,
  canUse,
  canPublish,
  canVersionsRead,
  canClone,
  canExport,
  canDelete,
  saveHint,
  duplicateTriggerRef,
  onTabChange,
  onFixInvalid,
  onSave,
  onDownload,
  onOpenModal,
  onDeleteRequest,
}: {
  availableTabs: ReadonlyArray<{ id: TabId; label: string }>;
  optimisticTab: TabId;
  tab: TabId;
  locked: boolean;
  pending: boolean;
  dirty: boolean;
  guarded: boolean;
  exporting: boolean;
  agentEnabled: boolean;
  enabledValue: boolean;
  onEnabledChange: (enabled: boolean) => void;
  canEnable: boolean;
  canSave: boolean;
  canUpdateConfig: boolean;
  canUse: boolean;
  canPublish: boolean;
  canVersionsRead: boolean;
  canClone: boolean;
  canExport: boolean;
  canDelete: boolean;
  saveHint: string | null;
  duplicateTriggerRef: RefObject<HTMLButtonElement | null>;
  onTabChange: (next: TabId) => void;
  onFixInvalid: () => void;
  onSave: () => void;
  onDownload: () => void;
  onOpenModal: (modal: EditorModal) => void;
  onDeleteRequest: () => void;
}) {
  return (
    <PageTopbar>
      <div className="flex min-w-0 flex-wrap items-center gap-3 border-b pb-3">
        <Tabs
          value={optimisticTab}
          onValueChange={(next, details) => {
            if (next === optimisticTab || locked) details?.cancel();
            else onTabChange(next as TabId);
          }}
          className="hidden min-w-0 md:flex"
        >
          <TabsList variant="line" aria-label="配置任务">
            {availableTabs.map((item) => (
              <TabsTrigger key={item.id} value={item.id} disabled={locked}>
                {item.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <Select
          value={optimisticTab}
          disabled={locked}
          items={availableTabs.map((item) => ({ value: item.id, label: item.label }))}
          onValueChange={(next, details) => {
            if (next === null || next === optimisticTab || locked) details.cancel();
            else onTabChange(next as TabId);
          }}
        >
          <SelectTrigger className="w-full md:hidden" aria-label="配置任务">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              {availableTabs.map((item) => (
                <SelectItem key={item.id} value={item.id}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
        {tab === 'config' ? (
          <div className="ml-auto flex min-w-0 flex-wrap items-center gap-2">
            <label
              data-disabled={pending}
              htmlFor="agent-enabled"
              className="-ml-1 inline-flex items-center gap-2 rounded-item p-1 text-sm text-muted-foreground transition-colors duration-150 ease-out-soft hover:bg-hover hover:text-fg"
            >
              <Switch
                disabled={pending || !canEnable}
                id="agent-enabled"
                checked={enabledValue}
                onCheckedChange={onEnabledChange}
                aria-label="启用专家"
                title={enabledValue ? '已启用，点击停用' : '已停用，点击启用'}
              />
              {enabledValue ? '已启用' : '已停用'}
            </label>
            <div className="flex min-w-0 flex-wrap items-center gap-2 [&>:last-child[data-variant=ghost][data-size=icon]]:-mr-2">
              {dirty ? (
                <span className="mr-1 inline-flex items-center gap-1.5 text-xs text-warning">
                  <span className="size-1.5 rounded-full bg-warning" aria-hidden="true" />
                  未保存
                </span>
              ) : null}
              {saveHint ? (
                <span className="mr-1 flex items-center gap-1.5 text-sm text-danger">
                  <span id="agent-save-hint" role="alert">
                    {saveHint}
                  </span>
                  <Button type="button" variant="link" size="xs" onClick={onFixInvalid}>
                    去修正
                  </Button>
                </span>
              ) : null}
              {dirty ? (
                <Button variant="outline" disabled={pending} onClick={() => onOpenModal('cancel')}>
                  取消
                </Button>
              ) : null}
              <Button
                disabled={!dirty || pending || saveHint !== null || !canSave}
                aria-busy={pending}
                aria-describedby={saveHint ? 'agent-save-hint' : undefined}
                onClick={onSave}
              >
                {pending ? (
                  '保存中…'
                ) : dirty ? (
                  '保存草稿'
                ) : (
                  <>
                    <Check data-icon="inline-start" /> 已保存
                  </>
                )}
              </Button>
              {canUpdateConfig && canUse ? (
                <Button variant="outline" disabled={pending} onClick={() => onOpenModal('trial')}>
                  <Play /> 试跑
                </Button>
              ) : null}
              {canPublish ? (
                <Button
                  disabled={pending || guarded}
                  title={guarded ? '先保存草稿再发布' : undefined}
                  onClick={() => onOpenModal('publish')}
                >
                  <Rocket /> 发布
                </Button>
              ) : null}
              {canVersionsRead ? (
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="版本历史"
                  title="配置版本历史"
                  disabled={pending}
                  onClick={() => onOpenModal('history')}
                >
                  <History />
                </Button>
              ) : null}
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      ref={duplicateTriggerRef}
                      variant="ghost"
                      size="icon"
                      aria-label="更多操作"
                      disabled={pending}
                    />
                  }
                >
                  <EllipsisVertical />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" sideOffset={4} className="w-40">
                  <DropdownMenuGroup>
                    {canClone ? (
                      <DropdownMenuItem
                        disabled={pending || dirty}
                        onSelect={() => onOpenModal('duplicate')}
                      >
                        <Copy /> 克隆专家
                      </DropdownMenuItem>
                    ) : null}
                    {canExport ? (
                      <DropdownMenuItem disabled={exporting} onSelect={onDownload}>
                        <Download /> {exporting ? '导出中…' : '导出 ZIP'}
                      </DropdownMenuItem>
                    ) : null}
                    {canEnable && agentEnabled ? (
                      <DropdownMenuItem
                        disabled={pending || guarded}
                        onSelect={() => onOpenModal('offline')}
                      >
                        <PowerOff /> 下线专家
                      </DropdownMenuItem>
                    ) : null}
                  </DropdownMenuGroup>
                  {canDelete ? (
                    <DropdownMenuItem
                      variant="destructive"
                      disabled={pending}
                      onSelect={onDeleteRequest}
                    >
                      <Trash2 /> 删除专家
                    </DropdownMenuItem>
                  ) : null}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>
        ) : null}
      </div>
    </PageTopbar>
  );
}
