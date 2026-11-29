import type { KnowledgeDocument } from '@agentport/shared';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { createMenuController } from '@ui-sdk/react/menu';
import { EllipsisVertical, FileText, FolderOpen, RefreshCw, Trash2 } from 'lucide-react';
import { useRef, useState } from 'react';
import { ConfirmDialog } from '../../../components/confirm-dialog.js';
import { documentStatusMap } from '../../../components/knowledge/knowledge-shared.js';
import { MappedStatusBadge } from '../../../components/list-scaffold.js';
import { Button } from '../../../components/ui/button.js';
import { Checkbox } from '../../../components/ui/checkbox.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../../components/ui/dropdown-menu.js';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../../../components/ui/table.js';
import { formatDateTime, formatRelative } from '../../../lib/format.js';
import { useDeleteKnowledgeDocument, useReprocessKnowledgeDocument } from '../../../lib/queries.js';
import { toastSuccess } from '../../../lib/toast.js';
import type { KnowledgeCaps } from './shared.js';

export function DocumentsTable({
  baseId,
  caps,
  documents,
  selectedIds,
  allSelected,
  onToggleAll,
  onToggleOne,
  onOpenDocument,
  onEdit,
  onViewJobs,
}: {
  baseId: string;
  caps: KnowledgeCaps;
  documents: KnowledgeDocument[];
  selectedIds: Set<string>;
  allSelected: boolean;
  onToggleAll: (checked: boolean) => void;
  onToggleOne: (id: string) => void;
  onOpenDocument: (documentId: string) => void;
  onEdit: (document: KnowledgeDocument) => void;
  onViewJobs: (documentId: string) => void;
}) {
  const removeDocument = useDeleteKnowledgeDocument(baseId);
  const reprocessDocument = useReprocessKnowledgeDocument(baseId);
  const [documentMenu] = useState(() => createMenuController<KnowledgeDocument>());
  const actionTriggerRef = useRef<HTMLElement | null>(null);
  const [confirmReprocess, setConfirmReprocess] = useState<KnowledgeDocument | null>(null);
  const [deleting, setDeleting] = useState<KnowledgeDocument | null>(null);

  return (
    <>
      <Table aria-label="文档列表">
        <TableHeader>
          <TableRow>
            {caps.content || caps.execute ? (
              <TableHead className="w-10">
                <Checkbox
                  checked={allSelected}
                  onCheckedChange={onToggleAll}
                  aria-label="选择全部文档"
                />
              </TableHead>
            ) : null}
            <TableHead>标题</TableHead>
            <TableHead className="w-24">状态</TableHead>
            <TableHead className="w-40">更新</TableHead>
            <TableHead className="w-12">
              <span className="sr-only">操作</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {documents.map((doc) => (
            <TableRow key={doc.id} data-selected={selectedIds.has(doc.id) || undefined}>
              {caps.content || caps.execute ? (
                <TableCell>
                  <Checkbox
                    checked={selectedIds.has(doc.id)}
                    onCheckedChange={() => onToggleOne(doc.id)}
                    aria-label={`选择 ${doc.title}`}
                  />
                </TableCell>
              ) : null}
              <TableCell className="max-w-0">
                <ButtonPrimitive
                  className="block w-full truncate text-left text-fg hover:underline"
                  title={doc.title}
                  onClick={() => {
                    actionTriggerRef.current = null;
                    onOpenDocument(doc.id);
                  }}
                >
                  {doc.title}
                </ButtonPrimitive>
                {doc.tags.length > 0 ? (
                  <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                    {doc.tags.join(' · ')}
                  </span>
                ) : null}
              </TableCell>
              <TableCell>
                <MappedStatusBadge value={doc.status} map={documentStatusMap} />
              </TableCell>
              <TableCell
                className="text-xs text-muted-foreground"
                title={formatDateTime(doc.updatedAt)}
              >
                {formatRelative(doc.updatedAt)}
              </TableCell>
              <TableCell>
                {caps.content ||
                (caps.execute &&
                  doc.disabledReason === null &&
                  doc.status !== 'disabled' &&
                  doc.currentVersionId !== null) ||
                (doc.status === 'failed' && doc.currentVersionId === null) ? (
                  <DropdownMenuTrigger
                    controller={documentMenu}
                    payload={doc}
                    render={
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`操作 ${doc.title}`}
                        onFocus={(e) => {
                          actionTriggerRef.current = e.currentTarget;
                        }}
                        onPointerDown={(e) => {
                          actionTriggerRef.current = e.currentTarget;
                        }}
                        onClick={(e) => {
                          actionTriggerRef.current = e.currentTarget;
                        }}
                      >
                        <EllipsisVertical />
                      </Button>
                    }
                  />
                ) : null}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {confirmReprocess ? (
        <ConfirmDialog
          open
          title="重新解析文档"
          description={`将重新解析「${confirmReprocess.title}」并生成新版本；人工编辑过的分块会被丢弃。`}
          confirmLabel="重新解析"
          finalFocus={() =>
            actionTriggerRef.current?.isConnected ? actionTriggerRef.current : null
          }
          onClose={() => setConfirmReprocess(null)}
          onConfirm={async () => {
            await reprocessDocument.mutateAsync(confirmReprocess.id);
            toastSuccess('已提交重新解析任务');
          }}
        />
      ) : null}
      {deleting ? (
        <ConfirmDialog
          open
          title="删除文档"
          description={`将删除「${deleting.title}」及其分块。引用它的 Wiki 页面会标记为待刷新。`}
          finalFocus={() =>
            actionTriggerRef.current?.isConnected ? actionTriggerRef.current : null
          }
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            await removeDocument.mutateAsync(deleting.id);
            toastSuccess('文档已删除');
          }}
        />
      ) : null}
      <DropdownMenu controller={documentMenu}>
        <DropdownMenuContent align="end" sideOffset={4} className="w-44">
          {(state) => {
            const doc = state.payload as KnowledgeDocument | undefined;
            if (!doc) return null;
            return (
              <DropdownMenuGroup>
                {caps.content ? (
                  <DropdownMenuItem onSelect={() => onEdit(doc)}>
                    <FolderOpen /> 移动 / 标注
                  </DropdownMenuItem>
                ) : null}
                {caps.execute &&
                doc.disabledReason === null &&
                doc.status !== 'disabled' &&
                (doc.currentVersionId !== null || doc.status === 'failed') ? (
                  <DropdownMenuItem onSelect={() => setConfirmReprocess(doc)}>
                    <RefreshCw /> 重新解析
                  </DropdownMenuItem>
                ) : null}
                {doc.status === 'failed' && doc.currentVersionId === null ? (
                  <DropdownMenuItem onSelect={() => onViewJobs(doc.id)}>
                    <FileText /> 查看处理记录
                  </DropdownMenuItem>
                ) : null}
                {caps.content ? (
                  <DropdownMenuItem variant="destructive" onSelect={() => setDeleting(doc)}>
                    <Trash2 /> 删除
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuGroup>
            );
          }}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}
