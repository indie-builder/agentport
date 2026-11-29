import type { MarketSkill, MarketView } from '@agentport/shared';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { Search, Sparkles } from 'lucide-react';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { PageNote } from '../../components/page.js';
import { ResourcePage } from '../../components/resource-page.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import { SegmentedToggle } from '../../components/view-toggle.js';
import { formatTokens } from '../../lib/format.js';
import { useInstallMarketSkill, useMarketSkills, type useSkills } from '../../lib/queries.js';
import { patchSearch } from '../../lib/search.js';

export const skillScopeOptions = [
  { value: 'internal', label: '内部' },
  { value: 'market', label: '市场' },
] as const;

const marketViewOptions = [
  { value: 'all-time', label: '总榜' },
  { value: 'trending', label: '趋势' },
  { value: 'hot', label: '新热' },
] as const;

export function MarketSkillsTab({
  skills,
  canInstall,
}: {
  skills: ReturnType<typeof useSkills>;
  canInstall: boolean;
}) {
  const navigate = useNavigate();
  const search = useSearch({ from: '/_shell/skills' });
  const install = useInstallMarketSkill();
  const view: MarketView = search.marketView ?? 'all-time';
  const query = search.q ?? '';
  const term = query.trim();
  const tooShort = term.length === 1;
  const market = useMarketSkills(view, query);
  const loaded = !skills.isPending && !skills.isError;
  const installedIds = new Set(
    (skills.data ?? []).map((skill) => skill.sourceId).filter((id): id is string => id !== null),
  );
  const clearSearch = () =>
    void navigate({ to: '/skills', search: patchSearch(search, { q: undefined }), replace: true });

  return (
    <ResourcePage
      section="skills"
      query={query}
      onQueryChange={(next) =>
        void navigate({
          to: '/skills',
          search: patchSearch(search, { q: next || undefined }),
          replace: true,
        })
      }
      count={tooShort ? undefined : (market.data?.length ?? 0)}
      status={
        tooShort ? 'success' : market.isPending || market.isDebouncing ? 'pending' : market.status
      }
      leadingFilters={
        <SegmentedToggle
          label="技能来源"
          value="market"
          options={skillScopeOptions}
          onChange={() =>
            void navigate({ to: '/skills', search: search.sort ? { sort: search.sort } : {} })
          }
        />
      }
      filters={
        query.trim() === '' ? (
          <SegmentedToggle
            label="榜单"
            value={view}
            options={marketViewOptions}
            onChange={(next) =>
              void navigate({
                to: '/skills',
                search: patchSearch(search, {
                  marketView: next === 'all-time' ? undefined : next,
                }),
              })
            }
          />
        ) : null
      }
    >
      {tooShort ? (
        <EmptyState
          variant="idle"
          scale="inline"
          icon={<Search aria-hidden="true" />}
          title="请至少输入 2 个字符开始检索"
        />
      ) : null}
      {loaded && !canInstall ? <PageNote title="当前账户没有安装市场技能的权限" /> : null}
      {skills.isPending ? <LoadingState rows={8} layout="list" /> : null}
      {skills.isError ? (
        <ErrorState error={skills.error} onRetry={() => void skills.refetch()} />
      ) : null}
      {loaded && !tooShort ? (
        <ListStateBoundary
          isLoading={market.isPending || market.isDebouncing}
          error={market.error}
          onRetry={() => void market.refetch()}
          loadingRows={8}
          loadingLayout="list"
          isEmpty={market.data !== undefined && market.data.length === 0}
          isFiltered={Boolean(term)}
          activeFilters={
            term ? [{ key: 'q', label: '关键词', value: term, onRemove: clearSearch }] : []
          }
          filteredEmpty={{
            title: `技能市场未找到「${term}」`,
            action: (
              <Button variant="outline" size="sm" onClick={clearSearch}>
                清除搜索
              </Button>
            ),
          }}
          empty={{
            icon: <Sparkles aria-hidden="true" />,
            title: '市场榜单暂时为空',
            action: (
              <Button variant="outline" size="sm" onClick={() => void market.refetch()}>
                刷新榜单
              </Button>
            ),
          }}
        >
          <div className="@container">
            <ul className="grid grid-cols-1 gap-x-6 gap-y-0.5 @4xl:grid-cols-2">
              {(market.data ?? []).map((item: MarketSkill) => {
                const installed = installedIds.has(item.id);
                const pending = install.isPending && install.variables?.id === item.id;
                return (
                  <li key={item.id} className="min-w-0">
                    <div className="flex min-w-0 items-center gap-3 px-2 py-2.5">
                      <span className="flex size-9 shrink-0 items-center justify-center rounded-item bg-muted text-muted-foreground">
                        <Sparkles aria-hidden="true" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <h2 className="truncate text-base font-medium text-fg" title={item.name}>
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
                        size="sm"
                        variant="outline"
                        disabled={installed || install.isPending || !canInstall}
                        aria-busy={pending}
                        aria-label={
                          installed
                            ? `${item.name} 已安装`
                            : canInstall
                              ? `安装 ${item.name}`
                              : `${item.name} 无法安装：当前账户没有安装市场技能的权限`
                        }
                        title={
                          !installed && !canInstall ? '当前账户没有安装市场技能的权限' : undefined
                        }
                        onClick={() => !install.isPending && install.mutate({ id: item.id })}
                      >
                        {installed ? '已安装' : pending ? '安装中…' : '安装'}
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        </ListStateBoundary>
      ) : null}
    </ResourcePage>
  );
}
