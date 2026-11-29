import {
  type KnowledgeBase,
  type KnowledgeDocument,
  knowledgeDocumentStatusSchema,
} from '@agentport/shared';
import type {
  KnowledgeContentKind,
  KnowledgeDocumentVersion,
  KnowledgeFolder,
  KnowledgeLocator,
  KnowledgeVersionOrigin,
} from '../../lib/api.js';
import { formatTimestamp } from '../../lib/format.js';
import type { StatusMapEntry } from '../list-scaffold.js';

export const baseStatusMap: Record<KnowledgeBase['status'], StatusMapEntry> = {
  active: { label: '启用', tone: 'success' },
  disabled: { label: '停用', tone: 'outline' },
};

export const documentStatusLabel = {
  pending: '排队',
  processing: '解析中',
  ready: '可检索',
  failed: '失败',
  disabled: '已停用',
} as const;

export const documentStatusMap: Record<keyof typeof documentStatusLabel, StatusMapEntry> = {
  pending: { label: '排队', tone: 'default' },
  processing: { label: '解析中', tone: 'default' },
  ready: { label: '可检索', tone: 'success' },
  failed: { label: '失败', tone: 'danger' },
  disabled: { label: '已停用', tone: 'outline' },
};

export const jobStatusLabel = {
  queued: '排队中',
  running: '运行中',
  succeeded: '成功',
  failed: '失败',
  cancelled: '已取消',
} as const;

export const jobStatusMap: Record<keyof typeof jobStatusLabel, StatusMapEntry> = {
  queued: { label: '排队中', tone: 'default' },
  running: { label: '运行中', tone: 'brand' },
  succeeded: { label: '成功', tone: 'success' },
  failed: { label: '失败', tone: 'danger' },
  cancelled: { label: '已取消', tone: 'outline' },
};

export const jobTypeLabel = {
  ingest: '文档摄取',
  reindex: '重建索引',
  sync: '来源同步',
  source_probe: '来源连接测试',
  wiki_generate: 'Wiki 生成',
  summary: '文档摘要',
  tag_generate: '文档标签',
  cleanup: '清理',
} as const;

export const sourceStatusLabel = {
  active: '启用',
  paused: '已暂停',
  auth_error: '凭证失效',
  disabled: '已停用',
} as const;

export const sourceStatusMap: Record<keyof typeof sourceStatusLabel, StatusMapEntry> = {
  active: { label: '启用', tone: 'success' },
  paused: { label: '已暂停', tone: 'outline' },
  auth_error: { label: '凭证失效', tone: 'danger' },
  disabled: { label: '已停用', tone: 'outline' },
};

export const pageStatusLabel = {
  draft: '草稿',
  published: '已发布',
  stale: '待刷新',
  failed: '生成失败',
} as const;

export const pageStatusMap: Record<keyof typeof pageStatusLabel, StatusMapEntry> = {
  draft: { label: '草稿', tone: 'outline' },
  published: { label: '已发布', tone: 'success' },
  stale: { label: '待刷新', tone: 'warn' },
  failed: { label: '生成失败', tone: 'danger' },
};

export const contentKindLabel: Record<KnowledgeContentKind, string> = {
  document: '文档',
  faq: 'FAQ',
  wiki: 'Wiki',
};

export function parseKnowledgeDocumentStatusFilter(
  next: string,
): 'all' | KnowledgeDocument['status'] | undefined {
  if (next === 'all') return 'all';
  const parsed = knowledgeDocumentStatusSchema.safeParse(next);
  return parsed.success ? parsed.data : undefined;
}

const originLabel: Record<KnowledgeVersionOrigin, string> = {
  source: '来源解析',
  manual: '人工编辑',
  faq: 'FAQ',
  wiki: 'Wiki',
};

export const AUDIO_MAX_BYTES = 25_000_000;
const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'm4a', 'flac', 'ogg']);
const AUDIO_MIME_TYPES = new Set([
  'audio/mpeg',
  'audio/wav',
  'audio/mp4',
  'audio/flac',
  'audio/ogg',
]);

export function isAudioUpload(file: { name: string; type: string }): boolean {
  const extension = file.name.split('.').pop()?.toLowerCase();
  return (
    (extension !== undefined && AUDIO_EXTENSIONS.has(extension)) ||
    file.type.toLowerCase().startsWith('audio/') ||
    file.type.toLowerCase() === 'application/ogg'
  );
}

export function isAudioMimeType(mimeType: string): boolean {
  return AUDIO_MIME_TYPES.has(mimeType.split(';')[0]?.trim().toLowerCase() ?? '');
}

export function treeFolders(
  folders: KnowledgeFolder[],
): Array<{ id: string; label: string; depth: number }> {
  const byParent = new Map<string | null, KnowledgeFolder[]>();
  for (const folder of folders) {
    const siblings = byParent.get(folder.parentId) ?? [];
    siblings.push(folder);
    byParent.set(folder.parentId, siblings);
  }
  const rows: Array<{ id: string; label: string; depth: number }> = [];
  const walk = (parentId: string | null, depth: number): void => {
    for (const folder of byParent.get(parentId) ?? []) {
      rows.push({ id: folder.id, label: folder.name, depth });
      walk(folder.id, depth + 1);
    }
  };
  walk(null, 0);
  return rows;
}

export function folderOptions(folders: KnowledgeFolder[]): Array<{ value: string; label: string }> {
  return [
    { value: 'null', label: '未分类' },
    ...treeFolders(folders).map((folder) => ({
      value: folder.id,
      label: `${'　'.repeat(folder.depth)}${folder.label}`,
    })),
  ];
}

export function versionLabel(version: KnowledgeDocumentVersion): string {
  return `v${version.version} · ${originLabel[version.origin] ?? version.origin}`;
}

function timeRangeLabel(fromMs: number, toMs: number): string {
  const withHours = fromMs >= 3_600_000 || toMs >= 3_600_000;
  return `${formatTimestamp(fromMs, withHours)}–${formatTimestamp(toMs, withHours)}`;
}

export function locatorLabel(locator: KnowledgeLocator | null | undefined): string | null {
  if (!locator) return null;
  const parts: string[] = [];
  if (locator.pageFrom !== undefined) {
    parts.push(
      locator.pageTo !== undefined && locator.pageTo !== locator.pageFrom
        ? `第 ${locator.pageFrom}–${locator.pageTo} 页`
        : `第 ${locator.pageFrom} 页`,
    );
  }
  if (locator.timeFromMs !== undefined && locator.timeToMs !== undefined) {
    parts.push(timeRangeLabel(locator.timeFromMs, locator.timeToMs));
  }
  if (locator.lineFrom !== undefined) {
    parts.push(
      locator.lineTo !== undefined && locator.lineTo !== locator.lineFrom
        ? `第 ${locator.lineFrom}–${locator.lineTo} 行`
        : `第 ${locator.lineFrom} 行`,
    );
  }
  if (locator.headingPath && locator.headingPath.length > 0) {
    parts.push(locator.headingPath.join(' › '));
  }
  if (locator.sheet) parts.push(`工作表 ${locator.sheet}`);
  if (locator.cellRange) parts.push(`单元格 ${locator.cellRange}`);
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function scoreKindLabel(scoreKind: 'rrf' | 'rerank' | undefined): string {
  return scoreKind === 'rerank' ? '重排分数' : 'RRF 分数';
}
