import { Toolbar, ToolbarButton } from '@ui-sdk/react/toolbar';
import { Pencil, Trash2 } from 'lucide-react';
import type { KnowledgeFaqSummary } from '../../../lib/api.js';
import { cn } from '../../../lib/cn.js';
import { MappedStatusBadge } from '../../list-scaffold.js';
import { StatusBadge } from '../../status-badge.js';
import { Button, buttonVariants } from '../../ui/button.js';
import { Checkbox } from '../../ui/checkbox.js';
import { documentStatusLabel } from '../knowledge-shared.js';
import { faqStatus, faqStatusMap } from './faq-shared.js';

export function FaqBatchBar({
  selectedCount,
  pending,
  onEnable,
  onDisable,
  onDelete,
  onClear,
}: {
  selectedCount: number;
  pending: boolean;
  onEnable: () => void;
  onDisable: () => void;
  onDelete: () => void;
  onClear: () => void;
}) {
  return (
    <Toolbar
      aria-label="FAQ 批量操作"
      className="flex min-w-0 flex-wrap items-center gap-2 rounded-item bg-sunken px-3 py-2"
    >
      <span className="text-xs text-fg">已选 {selectedCount} 个</span>
      <ToolbarButton
        className={buttonVariants({ variant: 'outline', size: 'sm' })}
        disabled={pending}
        onClick={onEnable}
      >
        启用
      </ToolbarButton>
      <ToolbarButton
        className={buttonVariants({ variant: 'outline', size: 'sm' })}
        disabled={pending}
        onClick={onDisable}
      >
        停用
      </ToolbarButton>
      <ToolbarButton
        className={buttonVariants({ variant: 'destructive', size: 'sm' })}
        disabled={pending}
        onClick={onDelete}
      >
        删除
      </ToolbarButton>
      <ToolbarButton
        className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }), 'ml-auto')}
        onClick={onClear}
      >
        取消选择
      </ToolbarButton>
    </Toolbar>
  );
}

export function FaqItemRow({
  item,
  caps,
  pending,
  selected,
  onToggleSelect,
  onEdit,
  onHistory,
  onPublish,
  onToggleStatus,
  onDelete,
}: {
  item: KnowledgeFaqSummary;
  caps: { content: boolean; publish: boolean };
  pending: boolean;
  selected: boolean;
  onToggleSelect: () => void;
  onEdit: () => void;
  onHistory: () => void;
  onPublish: () => void;
  onToggleStatus: () => void;
  onDelete: () => void;
}) {
  const disabledLock = item.disabledReason !== null && item.disabledReason !== 'manual';
  return (
    <li className="flex flex-col gap-1 border-b py-3 last:border-b-0">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
        {caps.content ? (
          <Checkbox
            className="self-center"
            checked={selected}
            onCheckedChange={onToggleSelect}
            aria-label={`选择 ${item.faq?.question ?? item.title}`}
          />
        ) : null}
        <span className="min-w-0 truncate text-sm font-medium text-fg">
          {item.faq?.question ?? item.title}
        </span>
        <MappedStatusBadge value={faqStatus(item)} map={faqStatusMap} />
        {item.faq && item.faq.answers.length > 1 ? (
          <span className="text-xs text-muted-foreground">{item.faq.answers.length} 个答案</span>
        ) : null}
        {item.faq ? (
          <span className="text-xs text-muted-foreground">
            {item.faq.answerStrategy === 'random' ? '随机一条' : '全部答案'}
          </span>
        ) : null}
        {item.faq?.isRecommended ? <StatusBadge tone="outline">推荐</StatusBadge> : null}
        {item.status === 'pending' ? null : (
          <span className="ml-auto text-xs text-muted-foreground">
            {documentStatusLabel[item.status]}
          </span>
        )}
      </div>
      {item.faq?.answers[0] ? (
        <p className="line-clamp-2 text-sm text-muted-foreground">{item.faq.answers[0]}</p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {caps.content ? (
          <Button variant="ghost" size="sm" disabled={item.faq === null} onClick={onEdit}>
            <Pencil data-icon="inline-start" aria-hidden="true" /> 编辑
          </Button>
        ) : null}
        <Button variant="ghost" size="sm" onClick={onHistory}>
          历史
        </Button>
        {caps.publish ? (
          <Button variant="ghost" size="sm" disabled={pending} onClick={onPublish}>
            发布草稿
          </Button>
        ) : null}
        {caps.content ? (
          <>
            <Button
              variant="ghost"
              size="sm"
              disabled={pending || disabledLock}
              title={disabledLock ? '来源失效导致的停用需先恢复来源' : undefined}
              onClick={onToggleStatus}
            >
              {item.status === 'disabled' ? '启用' : '停用'}
            </Button>
            <Button variant="destructive" size="sm" disabled={pending} onClick={onDelete}>
              <Trash2 data-icon="inline-start" aria-hidden="true" /> 删除
            </Button>
          </>
        ) : null}
      </div>
    </li>
  );
}
