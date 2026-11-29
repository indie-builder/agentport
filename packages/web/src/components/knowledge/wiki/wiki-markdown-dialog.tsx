import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { errorMessage } from '../../../lib/api.js';
import { knowledgeKeys, useSaveKnowledgeWikiPage } from '../../../lib/queries.js';
import { toastSuccess } from '../../../lib/toast.js';
import { ConfirmDialog } from '../../confirm-dialog.js';
import { FormDialog, FormField } from '../../form-fields.js';
import { Button } from '../../ui/button.js';
import { FieldError } from '../../ui/field.js';
import { Textarea } from '../../ui/textarea.js';

export function WikiMarkdownDialog({
  baseId,
  pageId,
  expectedVersion,
  markdown,
  onClose,
  onReload,
}: {
  baseId: string;
  pageId: string;
  expectedVersion: string | null;
  markdown: string;
  onClose: () => void;
  onReload: () => Promise<void>;
}) {
  const save = useSaveKnowledgeWikiPage(baseId);
  const client = useQueryClient();
  const [value, setValue] = useState(markdown);
  const [error, setError] = useState<string | null>(null);
  const [confirmReload, setConfirmReload] = useState(false);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  const pending = save.isPending || reloading;
  const finishRef = useRef<() => void>(onClose);

  return (
    <>
      <FormDialog
        onClose={onClose}
        title="编辑 Wiki 正文"
        size="md"
        formId="wiki-markdown-form"
        isDirty={value !== markdown}
        isSubmitting={pending}
        confirmDiscard={{ draft: 'Wiki 正文草稿会丢失。' }}
        onSubmit={() => {
          setError(null);
          save.mutate(
            { pageId, patch: { markdown: value, expectedVersion } },
            {
              onSuccess: () => {
                void client.invalidateQueries({ queryKey: knowledgeKeys.wikiLinks(pageId) });
                toastSuccess('Wiki 草稿已保存，发布后才会上线');
                finishRef.current();
              },
              onError: (reason) => setError(errorMessage(reason)),
            },
          );
        }}
        footer={(controls) => (
          <div className="flex justify-end gap-2">
            {error ? (
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                onClick={() => {
                  setConfirmReload(true);
                  setReloadError(null);
                }}
              >
                重新加载
              </Button>
            ) : null}
            <Button type="button" variant="outline" onClick={controls.close} disabled={pending}>
              取消
            </Button>
            <Button
              type="submit"
              form="wiki-markdown-form"
              disabled={pending || value.trim() === '' || value === markdown}
              aria-busy={pending}
            >
              {pending ? '保存中…' : '保存草稿'}
            </Button>
          </div>
        )}
      >
        {(controls) => {
          finishRef.current = controls.finish;
          return (
            <FormField
              label="Markdown"
              htmlFor="knowledge-wiki-markdown"
              error={error}
              errorId="knowledge-wiki-markdown-error"
              className="gap-1.5"
            >
              <Textarea
                id="knowledge-wiki-markdown"
                value={value}
                rows={14}
                disabled={pending}
                aria-invalid={error !== null}
                aria-describedby={error !== null ? 'knowledge-wiki-markdown-error' : undefined}
                onChange={(e) => setValue(e.target.value)}
                className="font-mono"
              />
            </FormField>
          );
        }}
      </FormDialog>
      <ConfirmDialog
        open={confirmReload}
        title="重新加载 Wiki 正文"
        description="当前草稿会被放弃，编辑器改为显示最新已发布版本。"
        confirmLabel="重新加载"
        confirmDisabled={pending}
        onClose={() => {
          setConfirmReload(false);
          setReloadError(null);
        }}
        onConfirm={async () => {
          setReloadError(null);
          setReloading(true);
          try {
            await onReload();
            finishRef.current();
          } finally {
            setReloading(false);
          }
        }}
        onError={(err) => setReloadError(errorMessage(err))}
      >
        {reloadError ? <FieldError>{reloadError}</FieldError> : null}
      </ConfirmDialog>
    </>
  );
}
