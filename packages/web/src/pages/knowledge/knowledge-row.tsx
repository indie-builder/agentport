import type { KnowledgeBase } from '@agentport/shared';
import { Link } from '@tanstack/react-router';
import type { MenuController } from '@ui-sdk/react/menu';
import {
  CirclePause,
  CirclePlay,
  Copy,
  Download,
  EllipsisVertical,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Settings,
  Trash2,
  Upload,
} from 'lucide-react';
import type { RefObject } from 'react';
import { baseStatusMap } from '../../components/knowledge/knowledge-shared.js';
import { MappedStatusBadge } from '../../components/list-scaffold.js';
import { RecordRows } from '../../components/record-rows.js';
import { Button } from '../../components/ui/button.js';
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '../../components/ui/card.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { FileInput, type FileInputController } from '../../components/ui/file-input.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';

export function KnowledgeHeaderActions({
  canCreate,
  canImport,
  canManageModels,
  showCreate,
  importPending,
  importController,
  createButtonRef,
  moreTriggerRef,
  onCreate,
  onImportFile,
  onOpenProfiles,
}: {
  canCreate: boolean;
  canImport: boolean;
  canManageModels: boolean;
  showCreate: boolean;
  importPending: boolean;
  importController: FileInputController;
  createButtonRef: RefObject<HTMLButtonElement | null>;
  moreTriggerRef: RefObject<HTMLButtonElement | null>;
  onCreate: () => void;
  onImportFile: (file: File) => void;
  onOpenProfiles: () => void;
}) {
  return (
    <>
      <FileInput
        controller={importController}
        aria-label="导入知识包"
        accept="application/zip,.zip"
        disabled={importPending}
        className="contents"
        onValueChange={(files, details) => {
          details.cancel();
          const file = files[0];
          if (file) onImportFile(file);
        }}
      />
      {canCreate && showCreate ? (
        <Button ref={createButtonRef} onClick={onCreate}>
          <Plus data-icon="inline-start" aria-hidden="true" /> 新建知识库
        </Button>
      ) : null}
      {canImport || canManageModels ? (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button ref={moreTriggerRef} variant="ghost" size="icon" aria-label="更多操作">
                <EllipsisVertical aria-hidden="true" />
              </Button>
            }
          />
          <DropdownMenuContent align="end" sideOffset={4} className="w-44">
            <DropdownMenuGroup>
              {canImport ? (
                <DropdownMenuItem
                  disabled={importPending}
                  aria-busy={importPending}
                  onSelect={() => importController.open()}
                >
                  <Upload aria-hidden="true" />
                  {importPending ? '导入中…' : '导入知识包'}
                </DropdownMenuItem>
              ) : null}
              {canManageModels ? (
                <DropdownMenuItem onSelect={onOpenProfiles}>
                  <Settings aria-hidden="true" /> 模型配置
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </>
  );
}

export function KnowledgeRow({
  base,
  pinned,
  menuController,
  onMenuTrigger,
  layout = 'row',
}: {
  base: KnowledgeBase;
  pinned: boolean;
  menuController: MenuController<KnowledgeBase>;
  onMenuTrigger: (trigger: HTMLElement) => void;
  layout?: 'row' | 'card';
}) {
  const link = (
    <Link
      to="/knowledge/$baseId"
      params={{ baseId: base.id }}
      aria-label={`查看知识库 ${base.name}`}
      className="absolute inset-0 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
    />
  );
  const pinIcon = pinned ? (
    <span className="flex shrink-0 items-center" title="已置顶">
      <Pin className="size-3.5 text-muted-foreground" aria-hidden="true" />
    </span>
  ) : null;
  const statusBadge = <MappedStatusBadge value={base.status} map={baseStatusMap} />;
  const menu = (
    <DropdownMenuTrigger
      controller={menuController}
      payload={base}
      render={
        <Button
          variant="ghost"
          size="icon"
          aria-label={`操作 ${base.name}`}
          onFocus={(e) => onMenuTrigger(e.currentTarget)}
          onPointerDown={(e) => onMenuTrigger(e.currentTarget)}
          onClick={(e) => onMenuTrigger(e.currentTarget)}
        >
          <EllipsisVertical />
        </Button>
      }
    />
  );

  if (layout === 'card') {
    return (
      <li className="min-w-0">
        <Card size="sm" className="relative h-full">
          {link}
          <CardHeader>
            <CardTitle className="min-w-0">
              <span className="flex min-w-0 items-center gap-2">
                {pinIcon}
                <h2 className="min-w-0 truncate text-sm font-medium text-fg" title={base.name}>
                  {base.name}
                </h2>
              </span>
            </CardTitle>
            <CardAction className="relative z-10 flex items-center gap-1">
              {statusBadge}
              {menu}
            </CardAction>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            {base.description ? (
              <p className="line-clamp-2 break-words text-sm text-muted-foreground">
                {base.description}
              </p>
            ) : null}
            <RecordRows
              rows={[
                {
                  label: '更新时间',
                  value: formatRelative(base.updatedAt),
                  title: formatDateTime(base.updatedAt),
                },
              ]}
            />
          </CardContent>
        </Card>
      </li>
    );
  }

  return (
    <li className="relative min-w-0 transition-colors duration-150 ease-out-soft hover:bg-hover">
      {link}
      <div className="flex min-h-14 items-center gap-4 py-2.5">
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex min-w-0 items-center gap-2">
            {pinIcon}
            <h2 className="min-w-0 truncate text-base font-medium text-fg" title={base.name}>
              {base.name}
            </h2>
            {statusBadge}
          </div>
          {base.description ? (
            <p className="truncate text-sm text-muted-foreground">{base.description}</p>
          ) : null}
        </div>
        <span
          className="shrink-0 text-xs tabular-nums text-muted-foreground"
          title={formatDateTime(base.updatedAt)}
        >
          {formatRelative(base.updatedAt)}
        </span>
        <div className="relative z-10 shrink-0">{menu}</div>
      </div>
    </li>
  );
}

export function KnowledgeRowMenu({
  controller,
  pinnedIds,
  pinPendingId,
  canUpdate,
  canCreate,
  canExport,
  canDelete,
  onTogglePin,
  onEdit,
  onDuplicate,
  onConfigure,
  onToggleStatus,
  onExport,
  onDelete,
}: {
  controller: MenuController<KnowledgeBase>;
  pinnedIds: Set<string>;
  pinPendingId: string | undefined;
  canUpdate: boolean;
  canCreate: boolean;
  canExport: boolean;
  canDelete: boolean;
  onTogglePin: (base: KnowledgeBase, pinned: boolean) => void;
  onEdit: (base: KnowledgeBase) => void;
  onDuplicate: (base: KnowledgeBase) => void;
  onConfigure: (base: KnowledgeBase) => void;
  onToggleStatus: (base: KnowledgeBase) => void;
  onExport: (base: KnowledgeBase) => void;
  onDelete: (base: KnowledgeBase) => void;
}) {
  return (
    <DropdownMenu controller={controller}>
      <DropdownMenuContent align="end" sideOffset={4} className="w-40">
        {(state) => {
          const base = state.payload as KnowledgeBase | undefined;
          if (!base) return null;
          const pinned = pinnedIds.has(base.id);
          return (
            <DropdownMenuGroup>
              <DropdownMenuItem
                disabled={pinPendingId === base.id}
                onSelect={() => onTogglePin(base, pinned)}
              >
                {pinned ? <PinOff /> : <Pin />}
                {pinned ? '取消置顶' : '置顶'}
              </DropdownMenuItem>
              {canUpdate ? (
                <DropdownMenuItem onSelect={() => onEdit(base)}>
                  <Pencil /> 编辑信息
                </DropdownMenuItem>
              ) : null}
              {canCreate ? (
                <DropdownMenuItem onSelect={() => onDuplicate(base)}>
                  <Copy /> 复制知识库
                </DropdownMenuItem>
              ) : null}
              {canUpdate ? (
                <DropdownMenuItem onSelect={() => onConfigure(base)}>
                  <Settings /> 设置
                </DropdownMenuItem>
              ) : null}
              {canUpdate ? (
                <DropdownMenuItem onSelect={() => onToggleStatus(base)}>
                  {base.status === 'active' ? <CirclePause /> : <CirclePlay />}
                  {base.status === 'active' ? '停用' : '启用'}
                </DropdownMenuItem>
              ) : null}
              {canExport ? (
                <DropdownMenuItem onSelect={() => onExport(base)}>
                  <Download /> 导出知识包
                </DropdownMenuItem>
              ) : null}
              {canDelete ? (
                <DropdownMenuItem variant="destructive" onSelect={() => onDelete(base)}>
                  <Trash2 /> 删除
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuGroup>
          );
        }}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
