import type { AgentSummary } from '@agentport/shared';
import { Link } from '@tanstack/react-router';
import * as L from 'lucide-react';

import { AgentAvatar } from '../../components/agent/agent-avatar.js';
import { RowActionTrigger, type useRowActionsMenu } from '../../components/row-actions-menu.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import * as C from '../../components/ui/card.js';
import { formatLastUsed } from '../../lib/format.js';
import { roleOf } from './agents-list-constants.js';

const TITLE_CLS =
  'block min-w-0 truncate rounded-item text-base font-medium text-fg transition-colors hover:text-primary hover:underline hover:underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
const TAG_CLS = 'rounded-tag bg-chip px-1.5 py-0.5 text-2xs text-muted-foreground';
const CARD_FOOT_CLS = 'flex items-center justify-between gap-2 [&>:last-child[data-variant=ghost]]:-mr-2.5';

export function AgentCard(p: {
  agent: AgentSummary;
  lifecycle: 'active' | 'archived' | 'deleted';
  canUse: boolean;
  importing: boolean;
  favoritePending: boolean;
  backTo: string;
  rowMenu: ReturnType<typeof useRowActionsMenu<AgentSummary>>;
  onToggleFavorite: (agent: AgentSummary) => void;
  onCaptureTrigger: (el: HTMLElement | null) => void;
  onOpenBadge: (e: { currentTarget: HTMLElement }, agentId: string) => void;
}) {
  const { agent: a, lifecycle, canUse, importing, favoritePending, backTo, rowMenu } = p;
  const rl = roleOf(a);
  const archived = a.archivedAt != null;
  const deleted = a.deletedAt != null;
  const tags = a.tags ?? [];
  const lastUsed = formatLastUsed(a.lastUsedAt);
  const badge = deleted ? '已删除' : archived ? '已归档' : !a.enabled ? '已停用' : null;
  const unavailableTitle =
    deleted || archived
      ? `专家${deleted ? '已删除' : '已归档'}，恢复后才能开始对话`
      : a.enabled
        ? '当前账户没有使用该专家的权限'
        : '专家已停用，启用后才能开始对话';
  const chatLabel = `与 ${a.name} 开始对话`;

  return (
    <li className="min-w-0">
      <C.Card gap="sm" className="h-full min-h-44">
        <C.CardHeader className="flex flex-row items-start gap-3">
          <AgentAvatar agent={a} />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <C.CardTitle>
              <h2 className="min-w-0">
                {archived || deleted ? (
                  <span className="block min-w-0 truncate text-base font-medium text-fg">{a.name}</span>
                ) : (
                  <Link
                    to="/agents/$agentId"
                    params={{ agentId: a.id }}
                    search={{ backTo }}
                    title={a.name}
                    disabled={importing}
                    className={TITLE_CLS}
                  >
                    {a.name}
                  </Link>
                )}
              </h2>
            </C.CardTitle>
            <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
              <span className="min-w-0 truncate" title={rl}>
                {rl}
              </span>
              {badge && <StatusBadge className="shrink-0">{badge}</StatusBadge>}
            </div>
            {tags.length > 0 && (
              <div className="flex flex-wrap gap-1">
                {tags.slice(0, 3).map((t) => (
                  <span key={t} className={TAG_CLS}>
                    {t}
                  </span>
                ))}
                {tags.length > 3 && (
                  <span title={tags.slice(3).join('、')} className={TAG_CLS}>
                    +{tags.length - 3}
                  </span>
                )}
              </div>
            )}
          </div>
          <C.CardAction className="flex items-center gap-1 self-start">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`${a.isFavorite ? '取消收藏' : '收藏'} ${a.name}`}
              aria-pressed={a.isFavorite}
              disabled={favoritePending || archived || deleted}
              onClick={() => p.onToggleFavorite(a)}
            >
              <L.Star className={a.isFavorite ? 'fill-current' : undefined} />
            </Button>
            <RowActionTrigger menu={rowMenu} row={a} label={`操作 ${a.name}`} onTrigger={p.onCaptureTrigger} />
          </C.CardAction>
        </C.CardHeader>
        <C.CardContent className="flex flex-1 flex-col justify-center gap-2">
          {a.description.trim() && (
            <C.CardDescription className="line-clamp-2 break-words">{a.description}</C.CardDescription>
          )}
          {a.enabled && !canUse && lifecycle === 'active' && (
            <p id={`agent-use-denied-${a.id}`} className="text-xs text-muted-foreground">
              当前账户没有使用该专家的权限，无法开始对话。
            </p>
          )}
          {lastUsed && <p className="text-xs text-muted-foreground">最近使用 {lastUsed}</p>}
        </C.CardContent>
        <C.CardContent className={CARD_FOOT_CLS}>
          {lifecycle === 'active' && a.enabled && canUse ? (
            <Link
              to="/chat"
              search={{ agent: a.id }}
              disabled={importing}
              aria-label={chatLabel}
              className={buttonVariants({ variant: 'secondary' })}
            >
              开始对话
            </Link>
          ) : (
            <Button
              variant="outline"
              disabled
              aria-label={chatLabel}
              aria-describedby={lifecycle === 'active' && a.enabled ? `agent-use-denied-${a.id}` : undefined}
              title={unavailableTitle}
            >
              开始对话
            </Button>
          )}
          <Button
            variant="ghost"
            aria-label={`查看 ${a.name} 工牌`}
            title="数字员工工牌"
            onClick={(e) => p.onOpenBadge(e, a.id)}
          >
            <L.IdCard data-icon="inline-start" /> 工牌
          </Button>
        </C.CardContent>
      </C.Card>
    </li>
  );
}
