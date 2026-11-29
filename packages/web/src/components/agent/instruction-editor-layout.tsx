import { Button as PrimitiveButton } from '@ui-sdk/react/button';
import { FileCode, Plus, Trash2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '../../lib/cn.js';
import { ConfirmDialog } from '../confirm-dialog.js';
import { SplitSidebarLayout } from '../list-scaffold.js';
import { EmptyState } from '../states.js';
import { Button } from '../ui/button.js';

export interface InstructionSidebarItem {
  key: string;
  active: boolean;
  title: string;
  subtitle?: string | undefined;
  description?: string | undefined;
  onSelect: () => void;
}

export function InstructionFileLayout({
  items,
  creating,
  hasSelection,
  canWrite,
  pending,
  saving,
  createLabel,
  emptyTitle,
  emptyDescription,
  readOnlyFooter,
  idleTitle,
  editorTitle,
  editorSubtitle,
  editorDescription,
  saveLabel,
  saveDisabled,
  deleteAriaLabel,
  onStartCreate,
  onSave,
  onRequestDelete,
  saveError,
  confirmDialog,
  children,
}: {
  items: readonly InstructionSidebarItem[];
  creating: boolean;
  hasSelection: boolean;
  canWrite: boolean;
  pending: boolean;
  saving: boolean;
  createLabel: string;
  emptyTitle: string;
  emptyDescription: string;
  readOnlyFooter: string;
  idleTitle: string;
  editorTitle: string;
  editorSubtitle?: string | undefined;
  editorDescription?: string | undefined;
  saveLabel: string;
  saveDisabled: boolean;
  deleteAriaLabel?: string | undefined;
  onStartCreate: () => void;
  onSave: () => void;
  onRequestDelete?: (() => void) | undefined;
  saveError: string | null;
  confirmDialog: {
    open: boolean;
    title: string;
    description: string;
    confirmLabel: string;
    onClose: () => void;
    onConfirm: () => Promise<void>;
  };
  children: ReactNode;
}) {
  const locked = pending || !canWrite;
  if (items.length === 0 && !creating) {
    return (
      <EmptyState
        variant="stage"
        scale="section"
        icon={<FileCode className="size-5" aria-hidden="true" />}
        title={emptyTitle}
        description={emptyDescription}
        action={
          canWrite ? (
            <Button disabled={pending} onClick={onStartCreate}>
              <Plus data-icon="inline-start" /> {createLabel}
            </Button>
          ) : undefined
        }
        footer={!canWrite ? readOnlyFooter : undefined}
      />
    );
  }

  return (
    <>
      <SplitSidebarLayout
        sidebar={
          <>
            <Button variant="outline" disabled={locked} onClick={onStartCreate}>
              <Plus data-icon="inline-start" /> {createLabel}
            </Button>
            <ul className="flex flex-col gap-0.5">
              {items.map((item) => (
                <li key={item.key} className="min-w-0 max-w-full">
                  <PrimitiveButton
                    disabled={pending}
                    aria-current={item.active ? 'true' : undefined}
                    onClick={item.onSelect}
                    className={cn(
                      'flex w-full max-w-full min-w-0 flex-col gap-0.5 rounded-item px-2 py-1.5 text-left transition-colors duration-150 ease-out-soft',
                      item.active ? 'bg-selected text-selected-foreground' : 'hover:bg-hover',
                    )}
                  >
                    <span className="w-full truncate text-sm font-medium">{item.title}</span>
                    {item.subtitle ? (
                      <span className="w-full truncate font-mono text-2xs text-muted-foreground">
                        {item.subtitle}
                      </span>
                    ) : null}
                    {item.description ? (
                      <span className="line-clamp-2 w-full text-xs text-muted-foreground">
                        {item.description}
                      </span>
                    ) : null}
                  </PrimitiveButton>
                </li>
              ))}
            </ul>
          </>
        }
        mainClassName="gap-3"
      >
        {creating || hasSelection ? (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="min-w-0 truncate text-md font-semibold text-fg">{editorTitle}</h2>
              {editorSubtitle ? (
                <span className="font-mono text-xs text-muted-foreground">{editorSubtitle}</span>
              ) : null}
              <div className="ml-auto flex shrink-0 items-center gap-2">
                {onRequestDelete ? (
                  <Button
                    variant="destructive"
                    size="icon"
                    aria-label={deleteAriaLabel}
                    title={deleteAriaLabel}
                    disabled={locked}
                    onClick={onRequestDelete}
                  >
                    <Trash2 aria-hidden="true" />
                  </Button>
                ) : null}
                <Button onClick={onSave} disabled={saveDisabled} aria-busy={saving}>
                  {saving ? '保存中…' : saveLabel}
                </Button>
              </div>
            </div>
            {editorDescription ? (
              <p className="text-sm text-muted-foreground">{editorDescription}</p>
            ) : null}
            {children}
            {saveError ? (
              <p role="alert" className="text-sm text-danger">
                {saveError}
              </p>
            ) : null}
          </>
        ) : (
          <EmptyState
            variant="idle"
            scale="panel"
            icon={<FileCode className="size-5" aria-hidden="true" />}
            title={idleTitle}
            action={
              canWrite ? (
                <Button variant="outline" size="sm" disabled={pending} onClick={onStartCreate}>
                  <Plus data-icon="inline-start" /> {createLabel}
                </Button>
              ) : undefined
            }
          />
        )}
      </SplitSidebarLayout>

      <ConfirmDialog
        open={confirmDialog.open}
        onClose={confirmDialog.onClose}
        title={confirmDialog.title}
        description={confirmDialog.description}
        confirmLabel={confirmDialog.confirmLabel}
        confirmDisabled={locked}
        onConfirm={confirmDialog.onConfirm}
      />
    </>
  );
}
