import type { KnowledgeBase } from '@agentport/shared';
import { Link } from '@tanstack/react-router';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { BaseInfoDialog } from '../../components/knowledge/knowledge-base-info.js';
import { DuplicateBaseDialog } from '../../components/knowledge/knowledge-duplicate-dialog.js';
import { KnowledgeProfilesDialog } from '../../components/knowledge/knowledge-profiles-dialog.js';
import { KnowledgeSettingsDialog } from '../../components/knowledge/knowledge-settings.js';
import { PageNote } from '../../components/page.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import type { AgentSummary } from '../../lib/api.js';
import { CreateBaseDialog } from './create-base-dialog.js';

export function KnowledgeImportNotes({
  failedImport,
  imported,
  importPending,
  onRetryImport,
  onDismissImported,
}: {
  failedImport: { file: File; message: string } | null;
  imported: { baseId: string; documents: number; wikiPages: number } | null;
  importPending: boolean;
  onRetryImport: (file: File) => void;
  onDismissImported: () => void;
}) {
  return (
    <>
      {failedImport ? (
        <PageNote
          tone="danger"
          title="知识包没有导入"
          description={failedImport.message}
          action={
            <Button
              variant="outline"
              size="sm"
              disabled={importPending}
              aria-busy={importPending}
              onClick={() => onRetryImport(failedImport.file)}
            >
              重试
            </Button>
          }
        />
      ) : null}
      {imported ? (
        <PageNote
          title="知识包已导入"
          description={`${imported.documents} 个文档、${imported.wikiPages} 个 Wiki 页面`}
          action={
            <div className="flex gap-2">
              <Link
                to="/knowledge/$baseId"
                params={{ baseId: imported.baseId }}
                className={buttonVariants({ variant: 'outline', size: 'sm' })}
              >
                打开知识库
              </Link>
              <Button variant="ghost" size="sm" onClick={onDismissImported}>
                关闭
              </Button>
            </div>
          }
        />
      ) : null}
    </>
  );
}

export function KnowledgePageDialogs({
  canManageModels,
  creating,
  editing,
  duplicating,
  configuring,
  profilesOpen,
  deleting,
  boundAgents,
  deletePending,
  createFinalFocus,
  actionFinalFocus,
  onCloseCreating,
  onCreated,
  onCloseEditing,
  onCloseDuplicating,
  onDuplicated,
  onCloseConfiguring,
  onCloseProfiles,
  onCloseDeleting,
  onConfirmDelete,
}: {
  canManageModels: boolean;
  creating: boolean;
  editing: KnowledgeBase | null;
  duplicating: KnowledgeBase | null;
  configuring: KnowledgeBase | null;
  profilesOpen: boolean;
  deleting: KnowledgeBase | null;
  boundAgents: AgentSummary[];
  deletePending: boolean;
  createFinalFocus: () => HTMLElement | null;
  actionFinalFocus: () => HTMLElement | null;
  onCloseCreating: () => void;
  onCreated: (base: { id: string; name: string }) => void;
  onCloseEditing: () => void;
  onCloseDuplicating: () => void;
  onDuplicated: (baseId: string) => void;
  onCloseConfiguring: () => void;
  onCloseProfiles: () => void;
  onCloseDeleting: () => void;
  onConfirmDelete: () => Promise<void>;
}) {
  return (
    <>
      {creating ? (
        <CreateBaseDialog
          canManageModels={canManageModels}
          finalFocus={createFinalFocus}
          onClose={onCloseCreating}
          onCreated={onCreated}
        />
      ) : null}
      {editing ? (
        <BaseInfoDialog base={editing} finalFocus={actionFinalFocus} onClose={onCloseEditing} />
      ) : null}
      {duplicating ? (
        <DuplicateBaseDialog
          base={duplicating}
          finalFocus={actionFinalFocus}
          onClose={onCloseDuplicating}
          onDuplicated={onDuplicated}
        />
      ) : null}
      {configuring ? (
        <KnowledgeSettingsDialog
          base={configuring}
          finalFocus={actionFinalFocus}
          onClose={onCloseConfiguring}
        />
      ) : null}
      {profilesOpen ? (
        <KnowledgeProfilesDialog
          finalFocus={() => actionFinalFocus() ?? createFinalFocus()}
          onClose={onCloseProfiles}
        />
      ) : null}
      {deleting ? (
        <ConfirmDialog
          open
          title="删除知识库"
          description={
            boundAgents.length > 0
              ? `将删除「${deleting.name}」的全部文档、Wiki 与索引，并解除与 ${boundAgents
                  .map((a) => a.name)
                  .join('、')} 的绑定。此操作不可撤销。`
              : `将删除「${deleting.name}」的全部文档、Wiki 与索引。此操作不可撤销。`
          }
          confirmLabel="删除"
          confirmDisabled={deletePending}
          finalFocus={actionFinalFocus}
          onClose={onCloseDeleting}
          onConfirm={onConfirmDelete}
        />
      ) : null}
    </>
  );
}
