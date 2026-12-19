import { type KnowledgeDocument, knowledgeDocumentStatusSchema } from '@agentport/shared';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { Toolbar, ToolbarButton } from '@ui-sdk/react/toolbar';
import {
  ChevronRight,
  File,
  FileAudio,
  FileCode,
  FileImage,
  FileSpreadsheet,
  FileText,
  Globe,
  type LucideIcon,
} from 'lucide-react';
import { type CSSProperties, type ReactNode, useState } from 'react';

import type {
  KnowledgeContentKind,
  KnowledgeDocumentVersion,
  KnowledgeFolder,
  KnowledgeLocator,
  KnowledgeVersionOrigin,
} from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { formatTimestamp } from '../../lib/format.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { buttonVariants } from '../ui/button.js';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible.js';
import { Field, FieldError, FieldLabel } from '../ui/field.js';
import {
  NumberInput,
  NumberInputControl,
  NumberInputDecrement,
  NumberInputGroup,
  NumberInputIncrement,
} from '../ui/number-input.js';
import { defined } from '../ui/part-class.js';
import { Switch } from '../ui/switch.js';

export type KnowledgeCaps = Record<
  'content' | 'sources' | 'execute' | 'publish' | 'update' | 'import' | 'export',
  boolean
>;

export const documentStatusLabel = {
  pending: '排队',
  processing: '解析中',
  ready: '可检索',
  failed: '失败',
  disabled: '已停用',
} as const;
export const documentStatusTone = {
  pending: 'default',
  processing: 'default',
  ready: 'success',
  failed: 'danger',
  disabled: 'outline',
} as const;
export const jobStatusLabel = {
  queued: '排队中',
  running: '运行中',
  succeeded: '成功',
  failed: '失败',
  cancelled: '已取消',
} as const;
export const jobStatusTone = {
  queued: 'default',
  running: 'brand',
  succeeded: 'success',
  failed: 'danger',
  cancelled: 'outline',
} as const;
export const jobTypeLabel = {
  ingest: '文档摄取',
  reindex: '重建索引',
  sync: '来源同步',
  source_probe: '来源连接测试',
  wiki_generate: 'Wiki 生成',
  summary: '文档摘要',
  tag_generate: '文档标签',
  question_generate: '生成问题',
  profile_generate: '生成画像',
  cleanup: '清理',
} as const;
export const sourceStatusLabel = {
  active: '启用',
  paused: '已暂停',
  auth_error: '凭证失效',
  disabled: '已停用',
} as const;
export const pageStatusLabel = { draft: '草稿', published: '已发布', stale: '待刷新', failed: '生成失败' } as const;
export const contentKindLabel: Record<KnowledgeContentKind, string> = { document: '文档', faq: 'FAQ', wiki: 'Wiki' };
export const sourceTypeLabel: Record<KnowledgeDocument['sourceType'], string> = {
  upload: '上传',
  url: '网址',
  manual: '手写',
  feishu_wiki: '飞书知识库',
  feishu_drive: '飞书云盘',
  lark_wiki: 'Lark Wiki',
  lark_drive: 'Lark Drive',
  github: 'GitHub',
  gitlab: 'GitLab',
  feed: 'RSS',
  notion: 'Notion',
  confluence: 'Confluence',
  yuque: '语雀',
  dingtalk: '钉钉',
  ima: 'ima',
  seafile: 'Seafile',
  nextcloud: 'Nextcloud',
  wecom_drive: '企微文档',
};

export function docFileType(doc: Pick<KnowledgeDocument, 'mimeType' | 'sourceType' | 'title' | 'sourcePath'>): {
  icon: LucideIcon;
  label: string;
} {
  if (doc.sourceType === 'url') return { icon: Globe, label: 'URL' };
  const mime = (doc.mimeType.split(';')[0] ?? '').trim().toLowerCase();
  const ext = (doc.sourcePath ?? doc.title).split('.').pop()?.toLowerCase() ?? '';
  if (mime === 'application/pdf' || ext === 'pdf') return { icon: FileText, label: 'PDF' };
  if (mime.startsWith('audio/') || mime === 'application/ogg' || AUDIO_EXTS.has(ext))
    return { icon: FileAudio, label: '音频' };
  if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg'].includes(ext))
    return { icon: FileImage, label: '图片' };
  if (
    mime === 'text/csv' ||
    mime === 'text/tab-separated-values' ||
    mime.includes('spreadsheet') ||
    mime.includes('excel') ||
    ['xlsx', 'xls', 'csv', 'tsv'].includes(ext)
  ) {
    return {
      icon: FileSpreadsheet,
      label: ext === 'csv' ? 'CSV' : ext === 'tsv' ? 'TSV' : 'XLSX',
    };
  }
  if (mime.includes('wordprocessingml') || mime === 'application/msword' || ['docx', 'doc'].includes(ext))
    return { icon: FileText, label: 'DOCX' };
  if (mime === 'text/markdown' || ['md', 'mdx'].includes(ext)) return { icon: FileText, label: 'MD' };
  if (
    mime === 'application/json' ||
    mime.includes('xml') ||
    ['json', 'ts', 'tsx', 'js', 'jsx', 'py', 'sql', 'yaml', 'yml', 'sh', 'css', 'html', 'xml'].includes(ext)
  ) {
    return { icon: FileCode, label: ext ? ext.toUpperCase().slice(0, 4) : 'CODE' };
  }
  if (mime.startsWith('text/') || ext === 'txt' || doc.sourceType === 'manual') return { icon: FileText, label: 'TXT' };
  return { icon: File, label: ext ? ext.toUpperCase().slice(0, 4) : 'FILE' };
}
const originLabel: Record<KnowledgeVersionOrigin, string> = {
  source: '来源解析',
  manual: '人工编辑',
  faq: 'FAQ',
  wiki: 'Wiki',
};

export const AUDIO_MAX_BYTES = 25_000_000;
const AUDIO_EXTS = new Set(['mp3', 'wav', 'm4a', 'flac', 'ogg']);
const AUDIO_MIMES = new Set(['audio/mpeg', 'audio/wav', 'audio/mp4', 'audio/flac', 'audio/ogg']);

export const isAudioUpload = (f: { name: string; type: string }) => {
  const ext = f.name.split('.').pop()?.toLowerCase();
  const mime = f.type.toLowerCase();
  return (ext !== undefined && AUDIO_EXTS.has(ext)) || mime.startsWith('audio/') || mime === 'application/ogg';
};
export const isAudioMimeType = (m: string) => AUDIO_MIMES.has(m.split(';')[0]?.trim().toLowerCase() ?? '');
export const parseKnowledgeDocumentStatusFilter = (next: string): 'all' | KnowledgeDocument['status'] | undefined =>
  next === 'all' ? 'all' : knowledgeDocumentStatusSchema.safeParse(next).data;
const splitBy = (s: string, sep: string) =>
  s
    .split(sep)
    .map((x) => x.trim())
    .filter(Boolean);
export const splitCsv = (s: string) => splitBy(s, ',');
export const splitLines = (s: string) => splitBy(s, '\n');
export const versionLabel = (v: KnowledgeDocumentVersion) => `v${v.version} · ${originLabel[v.origin] ?? v.origin}`;
export const scoreKindLabel = (k: 'rrf' | 'rerank' | undefined) => (k === 'rerank' ? '重排分数' : 'RRF 分数');
export const toastMut = (msg: string, after?: () => void) => ({
  onSuccess: () => {
    toastSuccess(msg);
    after?.();
  },
  onError: toastError,
});

export function treeFolders(folders: KnowledgeFolder[]) {
  const byParent = new Map<string | null, KnowledgeFolder[]>();
  for (const f of folders) {
    const list = byParent.get(f.parentId) ?? [];
    list.push(f);
    byParent.set(f.parentId, list);
  }
  const rows: Array<{ id: string; label: string; depth: number }> = [];
  const walk = (pid: string | null, depth: number) => {
    for (const f of byParent.get(pid) ?? []) {
      rows.push({ id: f.id, label: f.name, depth });
      walk(f.id, depth + 1);
    }
  };
  walk(null, 0);
  return rows;
}
export const folderOptions = (folders: KnowledgeFolder[]) => [
  { value: 'null', label: '未分类' },
  ...treeFolders(folders).map((f) => ({ value: f.id, label: `${'　'.repeat(f.depth)}${f.label}` })),
];

export function locatorLabel(loc: KnowledgeLocator | null | undefined): string | null {
  if (!loc) return null;
  const rng = (a: number, b: number | null | undefined, u: string) => `第 ${b && b !== a ? `${a}–${b}` : a} ${u}`;
  const parts: string[] = [];
  if (loc.pageFrom !== undefined) parts.push(rng(loc.pageFrom, loc.pageTo, '页'));
  if (loc.timeFromMs !== undefined && loc.timeToMs !== undefined) {
    const hrs = loc.timeFromMs >= 3_600_000 || loc.timeToMs >= 3_600_000;
    parts.push(`${formatTimestamp(loc.timeFromMs, hrs)}–${formatTimestamp(loc.timeToMs, hrs)}`);
  }
  if (loc.lineFrom !== undefined) parts.push(rng(loc.lineFrom, loc.lineTo, '行'));
  if (loc.headingPath?.length) parts.push(loc.headingPath.join(' › '));
  if (loc.sheet) parts.push(`工作表 ${loc.sheet}`);
  if (loc.cellRange) parts.push(`单元格 ${loc.cellRange}`);
  return parts.length ? parts.join(' · ') : null;
}

export function keyedEntries(lines: readonly string[], prefix: string) {
  const counts = new Map<string, number>();
  return lines.map((line) => {
    const n = (counts.get(line) ?? 0) + 1;
    counts.set(line, n);
    return { key: `${prefix}-${line}-${n}`, line };
  });
}

export function useSelection<T extends { id: string }>(items: readonly T[]) {
  const [rawIds, setRawIds] = useState<Set<string>>(() => new Set());
  const visibleIds = new Set(items.map((x) => x.id));
  const ids = new Set<string>();
  for (const id of rawIds) {
    if (visibleIds.has(id)) ids.add(id);
  }
  if (ids.size < rawIds.size) {
    setRawIds(ids);
  }
  const toggle = (id: string) =>
    setRawIds((cur) => {
      const next = new Set<string>();
      for (const curId of cur) {
        if (visibleIds.has(curId)) next.add(curId);
      }
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  return {
    ids,
    selected: items.filter((x) => ids.has(x.id)),
    all: items.length > 0 && items.every((x) => ids.has(x.id)),
    toggle,
    setIds: (nextIds: Iterable<string>) => {
      const next = new Set<string>();
      for (const id of nextIds) {
        if (visibleIds.has(id)) next.add(id);
      }
      setRawIds(next);
    },
    setAll: (checked: boolean) => setRawIds(checked ? new Set(items.map((x) => x.id)) : new Set()),
    clear: () => setRawIds(new Set()),
  };
}

export const InlineSwitch = (p: {
  label: string;
  ariaLabel?: string | undefined;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean | undefined;
}) => (
  <span className="flex items-center gap-2 text-sm text-muted-foreground">
    <Switch
      checked={p.checked}
      onCheckedChange={p.onChange}
      aria-label={p.ariaLabel ?? p.label}
      {...defined({ disabled: p.disabled })}
    />
    {p.label}
  </span>
);

export const Disclosure = (p: {
  label: ReactNode;
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  className?: string | undefined;
  triggerClassName?: string | undefined;
  children: ReactNode;
}) => (
  <Collapsible className={p.className} {...defined({ open: p.open, onOpenChange: p.onOpenChange })}>
    <CollapsibleTrigger
      type="button"
      className={cn(
        'group flex w-full cursor-pointer items-center gap-1 text-left text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring',
        p.triggerClassName,
      )}
    >
      <ChevronRight
        className="size-3.5 shrink-0 transition-transform group-aria-expanded:rotate-90"
        aria-hidden="true"
      />
      {p.label}
    </CollapsibleTrigger>
    <CollapsibleContent keepMounted hiddenUntilFound>
      {p.children}
    </CollapsibleContent>
  </Collapsible>
);

export const BatchBar = (p: {
  label: string;
  count: number;
  floating?: boolean | undefined;
  actions: readonly {
    label: string;
    icon?: LucideIcon | undefined;
    variant?: 'outline' | 'destructive' | undefined;
    disabled?: boolean | undefined;
    busy?: boolean | undefined;
    title?: string | undefined;
    show?: boolean | undefined;
    onClick: () => void;
  }[];
  onClear: () => void;
}) => (
  <Toolbar
    aria-label={p.label}
    className={cn(
      'flex min-w-0 flex-wrap items-center gap-2',
      p.floating
        ? 'sticky bottom-4 z-30 mx-auto w-fit max-w-full rounded-dialog border border-line-strong bg-surface/95 px-3.5 py-2 shadow-overlay backdrop-blur-sm'
        : 'rounded-item bg-sunken px-3 py-2',
    )}
  >
    <span className="text-xs font-medium tabular-nums text-fg">已选 {p.count} 项</span>
    {p.actions
      .filter((a) => a.show !== false)
      .map((a) => (
        <ToolbarButton
          key={a.label}
          className={buttonVariants({ variant: a.variant ?? 'outline', size: 'sm' })}
          onClick={a.onClick}
          {...defined({ disabled: a.disabled, 'aria-busy': a.busy, title: a.title })}
        >
          {a.icon && <a.icon data-icon="inline-start" aria-hidden="true" />}
          {a.label}
        </ToolbarButton>
      ))}
    <ToolbarButton
      className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }), !p.floating && 'ml-auto')}
      onClick={p.onClear}
    >
      取消选择
    </ToolbarButton>
  </Toolbar>
);

export const TreeItemButton = (p: {
  active: boolean;
  depth?: number | undefined;
  onClick: () => void;
  dataPageId?: string | undefined;
  className?: string | undefined;
  children: ReactNode;
}) => (
  <ButtonPrimitive
    aria-current={p.active ? 'true' : undefined}
    onClick={p.onClick}
    style={{ '--tree-indent': `${8 + (p.depth ?? 0) * 12}px` } as CSSProperties}
    {...(p.dataPageId ? { 'data-page-id': p.dataPageId } : {})}
    className={cn(
      'flex min-w-0 rounded-item py-1.5 pr-2 pl-(--tree-indent) text-left text-sm transition-colors duration-150 ease-out-soft',
      p.active
        ? 'bg-selected font-medium text-selected-foreground'
        : 'text-muted-foreground hover:bg-hover hover:text-fg',
      p.className,
    )}
  >
    {p.children}
  </ButtonPrimitive>
);

export const LineDiffColumns = (p: {
  addedLines: readonly string[];
  removedLines: readonly string[];
  addedLabel?: string;
  removedLabel?: string;
}) => (
  <div className="grid min-w-0 gap-3 sm:grid-cols-2">
    {[
      {
        entries: keyedEntries(p.addedLines, 'add'),
        label: p.addedLabel ?? '新增行',
        prefix: '+',
        tone: 'text-success',
        key: 'add',
      },
      {
        entries: keyedEntries(p.removedLines, 'rem'),
        label: p.removedLabel ?? '删除行',
        prefix: '−',
        tone: 'text-danger',
        key: 'rem',
      },
    ].map((c) => (
      <div key={c.key} className="flex min-w-0 flex-col gap-1">
        <span className={cn('text-xs font-medium', c.tone)}>{c.label}</span>
        {!c.entries.length ? (
          <span className="text-xs text-muted-foreground">无</span>
        ) : (
          <ul className="flex flex-col gap-0.5 font-mono text-2xs">
            {c.entries.map((e) => (
              <li key={e.key} className={cn('whitespace-pre-wrap break-words', c.tone)}>
                {c.prefix} {e.line}
              </li>
            ))}
          </ul>
        )}
      </div>
    ))}
  </div>
);

export const NumericStepField = (p: {
  id: string;
  label: string;
  value: number | null;
  onChange: (next: number | null) => void;
  min?: number | undefined;
  max?: number | undefined;
  step?: number | undefined;
  disabled?: boolean | undefined;
  invalid?: boolean | undefined;
  error?: ReactNode | undefined;
  inputRef?: ((el: HTMLInputElement | null) => void) | undefined;
  onBlur?: (() => void) | undefined;
  className?: string | undefined;
  inputClassName?: string | undefined;
  inputMode?: 'numeric' | 'decimal' | undefined;
}) => (
  <Field className={cn('gap-1', p.className)} data-invalid={p.invalid || undefined}>
    <FieldLabel htmlFor={p.id}>{p.label}</FieldLabel>
    <NumberInput
      value={p.value}
      step={p.step ?? 1}
      className={p.inputClassName}
      onValueChange={(next) => p.onChange(next)}
      {...defined({ min: p.min, max: p.max, disabled: p.disabled })}
    >
      <NumberInputGroup>
        <NumberInputDecrement />
        <NumberInputControl id={p.id} {...defined({ ref: p.inputRef, inputMode: p.inputMode, onBlur: p.onBlur })} />
        <NumberInputIncrement />
      </NumberInputGroup>
    </NumberInput>
    {p.error && <FieldError id={`${p.id}-error`}>{p.error}</FieldError>}
  </Field>
);
