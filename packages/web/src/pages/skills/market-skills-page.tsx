import { useNavigate, useSearch } from '@tanstack/react-router';
import * as I from 'lucide-react';

import * as CC from '../../components/crud-collection.js';
import { PageNote } from '../../components/page.js';
import { Button } from '../../components/ui/button.js';
import { SegmentedToggle } from '../../components/view-toggle.js';
import type { MarketSkill, MarketView } from '../../lib/api.js';
import { formatTokens } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { MARKET_VIEWS, SCOPE_OPTS } from './shared.js';

const SHORT_EMPTY = {
  variant: 'idle' as const,
  scale: 'inline' as const,
  icon: <I.Search aria-hidden="true" />,
  title: '请至少输入 2 个字符开始检索',
};

export function MarketSkillsPage(p: {
  skills: ReturnType<typeof Q.useSkills>;
  install: ReturnType<typeof Q.useInstallMarketSkill>;
  canInstall: boolean;
}) {
  const { skills, install, canInstall } = p;
  const navigate = useNavigate();
  const search = useSearch({ from: '/_shell/skills' });
  const view = (search.marketView ?? 'all-time') as MarketView;
  const query = search.q ?? '';
  const term = query.trim();
  const tooShort = term.length === 1;
  const market = Q.useMarketSkills(view, query);
  const installedIds = new Set((skills.data ?? []).map((s) => s.sourceId).filter((id): id is string => id !== null));
  const nav = (next: typeof search, replace = false) => void navigate({ to: '/skills', search: next, replace });
  const clearSearch = () => nav({ ...search, q: undefined }, true);
  const status =
    skills.isPending || (!tooShort && (market.isPending || market.isDebouncing))
      ? 'pending'
      : skills.isError || (!tooShort && market.isError)
        ? 'error'
        : 'success';

  return (
    <CC.CrudCollection
      section="skills"
      search={query}
      onSearchChange={(q) => nav({ ...search, q: q || undefined }, true)}
      count={tooShort ? undefined : (market.data?.length ?? 0)}
      status={status}
      error={skills.isError ? skills.error : market.error}
      onRetry={() => void (skills.isError ? skills.refetch() : market.refetch())}
      loadingRows={8}
      rows={tooShort ? [] : (market.data ?? [])}
      rowKey={(m: MarketSkill) => m.id}
      columns={[]}
      view="cards"
      cardGridClassName="grid-cols-1 gap-x-6 gap-y-0 border-t border-line pt-0 @4xl:grid-cols-2"
      leadingFilters={
        <SegmentedToggle
          label="技能来源"
          value="market"
          options={SCOPE_OPTS}
          onChange={() => nav(search.sort ? { sort: search.sort } : {})}
        />
      }
      filters={
        !term && (
          <SegmentedToggle
            label="榜单"
            value={view}
            options={MARKET_VIEWS}
            onChange={(n) => nav({ ...search, marketView: n === 'all-time' ? undefined : (n as MarketView) })}
          />
        )
      }
      beforeContent={
        !skills.isPending && !skills.isError && !canInstall ? (
          <PageNote title="当前账户没有安装市场技能的权限" />
        ) : undefined
      }
      empty={
        tooShort
          ? SHORT_EMPTY
          : {
              variant: 'idle',
              scale: 'section',
              icon: <I.Sparkles aria-hidden="true" />,
              title: '市场榜单暂时为空',
              action: (
                <Button variant="outline" size="sm" onClick={() => void market.refetch()}>
                  刷新榜单
                </Button>
              ),
            }
      }
      filteredEmpty={
        tooShort
          ? SHORT_EMPTY
          : {
              variant: 'filter',
              scale: 'section',
              title: `技能市场未找到「${term}」`,
              action: (
                <Button variant="outline" size="sm" onClick={clearSearch}>
                  清除搜索
                </Button>
              ),
            }
      }
      filterChips={term && !tooShort ? CC.mkChip('q', '关键词', term, clearSearch) : undefined}
      onClearFilters={clearSearch}
      renderCard={(item) => {
        const installed = installedIds.has(item.id);
        const pending = install.isPending && install.variables?.id === item.id;
        const label = installed
          ? `${item.name} 已安装`
          : canInstall
            ? `安装 ${item.name}`
            : `${item.name} 无法安装：当前账户没有安装市场技能的权限`;
        return (
          <div className="flex min-w-0 items-center gap-3 border-b border-line px-2 py-2.5 transition-colors duration-150 ease-out-soft hover:bg-hover">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-item bg-muted text-muted-foreground">
              <I.Sparkles aria-hidden="true" />
            </span>
            <div className="min-w-0 flex-1">
              <h2 className="truncate text-sm font-medium text-fg" title={item.name}>
                {item.name}
              </h2>
              <p className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
                <span className="truncate font-mono" title={item.source}>
                  {item.source}
                </span>
                <span aria-hidden="true">·</span>
                <span className="shrink-0">{formatTokens(item.installs)} 次安装</span>
              </p>
            </div>
            <Button
              variant="outline"
              size="sm"
              disabled={installed || install.isPending || !canInstall}
              aria-busy={pending}
              aria-label={label}
              title={!installed && !canInstall ? '当前账户没有安装市场技能的权限' : undefined}
              onClick={() => !install.isPending && install.mutate({ id: item.id })}
            >
              {installed ? '已安装' : pending ? '安装中…' : '安装'}
            </Button>
          </div>
        );
      }}
    />
  );
}
