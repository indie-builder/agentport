import type { KnowledgeDocument, KnowledgeDocumentMetadata } from '@agentport/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Filter, Pencil, Plus, Tag, Trash2 } from 'lucide-react';
import { useState } from 'react';

import { rpc } from '../../lib/orpc.js';
import { knowledgeKeys } from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { EmptyState } from '../states.js';
import { Button } from '../ui/button.js';
import { Field, FieldError, FieldLabel } from '../ui/field.js';
import { Input } from '../ui/input.js';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover.js';

const MAX_KEYS = 32;
const MAX_KEY_LEN = 64;
const MAX_VAL_LEN = 500;

type KvRow = { id: string; key: string; value: string };

function rowsFromRecord(record: KnowledgeDocumentMetadata): KvRow[] {
  return Object.entries(record).map(([key, value]) => ({
    id: crypto.randomUUID(),
    key,
    value,
  }));
}

function validateRows(
  rows: readonly KvRow[],
): { ok: true; data: KnowledgeDocumentMetadata } | { ok: false; error: string } {
  if (rows.length > MAX_KEYS) {
    return { ok: false, error: `最多支持 ${MAX_KEYS} 个自定义元数据字段` };
  }
  const seen = new Set<string>();
  const out: KnowledgeDocumentMetadata = {};
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row) continue;
    const key = row.key.trim();
    if (!key) return { ok: false, error: `第 ${i + 1} 行键名不能为空` };
    if (key.length > MAX_KEY_LEN) return { ok: false, error: `键名「${key}」超过 ${MAX_KEY_LEN} 个字符` };
    if (seen.has(key)) return { ok: false, error: `存在重复的键名「${key}」，请去重后再保存` };
    if (row.value.length > MAX_VAL_LEN) return { ok: false, error: `键「${key}」的值超过 ${MAX_VAL_LEN} 个字符` };
    seen.add(key);
    out[key] = row.value;
  }
  return { ok: true, data: out };
}

export function DocumentMetadataEditor({ document, canManage }: { document: KnowledgeDocument; canManage: boolean }) {
  const queryClient = useQueryClient();
  const entries = Object.entries(document.customMetadata ?? {});
  const [editing, setEditing] = useState(false);
  const [rows, setRows] = useState<KvRow[]>([]);
  const [error, setError] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: (metadata: KnowledgeDocumentMetadata) =>
      rpc.knowledge.documents.updateMetadata({
        params: { documentId: document.id },
        body: { metadata },
      }),
    onSuccess: (updated) => {
      queryClient.setQueryData(['knowledge', 'document', document.id], updated);
      void queryClient.invalidateQueries({ queryKey: knowledgeKeys.documents(document.baseId) });
      setEditing(false);
      setError(null);
      toastSuccess('自定义元数据已保存');
    },
    onError: toastError,
  });

  const startEdit = () => {
    const initial = rowsFromRecord(document.customMetadata ?? {});
    setRows(initial.length ? initial : [{ id: crypto.randomUUID(), key: '', value: '' }]);
    setError(null);
    setEditing(true);
  };

  const handleSave = () => {
    const nonEmptyRows = rows.filter((r) => r.key.trim() !== '' || r.value !== '');
    const checked = validateRows(nonEmptyRows);
    if (!checked.ok) {
      setError(checked.error);
      return;
    }
    setError(null);
    save.mutate(checked.data);
  };

  if (editing) {
    return (
      <div className="flex flex-col gap-3 rounded-item border border-line bg-surface p-3">
        <div className="flex flex-col gap-2">
          {rows.map((row, idx) => (
            <div key={row.id} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_auto] items-center gap-2">
              <Input
                value={row.key}
                maxLength={MAX_KEY_LEN}
                disabled={save.isPending}
                aria-label={`元数据键 ${idx + 1}`}
                placeholder="键名（如 department）"
                className="font-mono text-xs"
                onChange={(e) => {
                  const next = e.target.value;
                  setRows((cur) => cur.map((r) => (r.id === row.id ? { ...r, key: next } : r)));
                }}
              />
              <Input
                value={row.value}
                maxLength={MAX_VAL_LEN}
                disabled={save.isPending}
                aria-label={`元数据值 ${idx + 1}`}
                placeholder="键值"
                onChange={(e) => {
                  const next = e.target.value;
                  setRows((cur) => cur.map((r) => (r.id === row.id ? { ...r, value: next } : r)));
                }}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                disabled={save.isPending}
                aria-label={`删除元数据行 ${idx + 1}`}
                onClick={() => setRows((cur) => cur.filter((r) => r.id !== row.id))}
              >
                <Trash2 className="size-3.5" aria-hidden="true" />
              </Button>
            </div>
          ))}
        </div>
        {error && <FieldError>{error}</FieldError>}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={save.isPending || rows.length >= MAX_KEYS}
            onClick={() => setRows((cur) => [...cur, { id: crypto.randomUUID(), key: '', value: '' }])}
          >
            <Plus data-icon="inline-start" aria-hidden="true" />
            添加字段（{rows.length}/{MAX_KEYS}）
          </Button>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={save.isPending}
              onClick={() => {
                setEditing(false);
                setError(null);
              }}
            >
              取消
            </Button>
            <Button type="button" size="sm" disabled={save.isPending} aria-busy={save.isPending} onClick={handleSave}>
              {save.isPending ? '保存中…' : '保存元数据'}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2.5">
      {entries.length === 0 ? (
        <EmptyState variant="idle" scale="inline" icon={<Tag aria-hidden="true" />} title="暂无自定义元数据" />
      ) : (
        <dl className="grid gap-x-6 gap-y-2 rounded-item border border-line bg-surface px-3 py-2.5 sm:grid-cols-2">
          {entries.map(([k, v]) => (
            <div key={k} className="flex min-w-0 flex-col gap-0.5">
              <dt className="truncate font-mono text-2xs text-muted-foreground" title={k}>
                {k}
              </dt>
              <dd className="min-w-0 break-words text-sm text-fg">{v || '—'}</dd>
            </div>
          ))}
        </dl>
      )}
      {canManage && (
        <Button type="button" variant="outline" size="sm" className="self-start" onClick={startEdit}>
          <Pencil data-icon="inline-start" aria-hidden="true" />
          {entries.length > 0 ? '编辑元数据' : '添加元数据'}
        </Button>
      )}
    </div>
  );
}

export function MetadataFilterPopover({
  value,
  onChange,
}: {
  value: { key: string; value: string } | null;
  onChange: (next: { key: string; value: string } | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [keyDraft, setKeyDraft] = useState(value?.key ?? '');
  const [valDraft, setValDraft] = useState(value?.value ?? '');
  const [err, setErr] = useState<string | null>(null);

  const handleOpenChange = (next: boolean) => {
    if (next) {
      setKeyDraft(value?.key ?? '');
      setValDraft(value?.value ?? '');
      setErr(null);
    }
    setOpen(next);
  };

  const apply = () => {
    const k = keyDraft.trim();
    const v = valDraft.trim();
    if (!k) {
      if (!v) {
        onChange(null);
        setOpen(false);
        return;
      }
      setErr('按元数据筛选时请填写键名');
      return;
    }
    setErr(null);
    onChange({ key: k, value: v });
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        render={
          <Button variant="outline" size="sm" aria-label="按元数据筛选">
            <Filter data-icon="inline-start" aria-hidden="true" />
            元数据
            {value && <span className="ml-1 rounded-full bg-selected px-1.5 text-xs">1</span>}
          </Button>
        }
      />
      <PopoverContent align="start" className="w-72">
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            apply();
          }}
        >
          <Field className="gap-1">
            <FieldLabel htmlFor="doc-meta-filter-key">元数据键名</FieldLabel>
            <Input
              id="doc-meta-filter-key"
              value={keyDraft}
              maxLength={MAX_KEY_LEN}
              placeholder="例如 department"
              className="font-mono text-xs"
              onChange={(e) => setKeyDraft(e.target.value)}
            />
          </Field>
          <Field className="gap-1">
            <FieldLabel htmlFor="doc-meta-filter-val">元数据值（可选）</FieldLabel>
            <Input
              id="doc-meta-filter-val"
              value={valDraft}
              maxLength={MAX_VAL_LEN}
              placeholder="留空匹配包含该键的所有文档"
              onChange={(e) => setValDraft(e.target.value)}
            />
          </Field>
          {err && <FieldError>{err}</FieldError>}
          <div className="flex items-center justify-between gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={!value && !keyDraft && !valDraft}
              onClick={() => {
                setKeyDraft('');
                setValDraft('');
                setErr(null);
                onChange(null);
                setOpen(false);
              }}
            >
              清除
            </Button>
            <Button type="submit" size="sm">
              应用筛选
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}
