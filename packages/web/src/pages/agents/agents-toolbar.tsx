import { AGENT_ROLES } from '@agentport/shared';
import * as L from 'lucide-react';

import { FilterPopover } from '../../components/filter-popover.js';
import { FilterSelect } from '../../components/filter-select.js';
import { PageToolbar } from '../../components/page.js';
import { SearchInput } from '../../components/search-input.js';
import { Button } from '../../components/ui/button.js';
import { isLifecycle, isStatus, LIFECYCLE_OPTS, ROLE_OPTS, SORT_OPTS, STATUS_OPTS } from './agents-list-constants.js';

type AgentSort = 'newest' | 'name' | 'recent';
type AgentSearchPatch = {
  q?: string | undefined;
  lifecycle?: 'active' | 'archived' | 'deleted' | undefined;
  status?: 'all' | 'enabled' | 'disabled' | undefined;
  role?: (typeof AGENT_ROLES)[number] | undefined;
  tag?: string | undefined;
  favorite?: '1' | undefined;
  sort?: 'newest' | 'name' | undefined;
  order?: 'recent' | undefined;
};

export function AgentsToolbar(p: {
  query: string;
  lifecycle: 'active' | 'archived' | 'deleted';
  status: 'all' | 'enabled' | 'disabled';
  role: string;
  tag: string;
  sort: AgentSort;
  favoriteOnly: boolean;
  hasRoleData: boolean;
  activeFilterCount: number;
  tagOpts: readonly { value: string; label: string }[];
  onPatchSearch: (patch: AgentSearchPatch, replace?: boolean) => void;
}) {
  return (
    <PageToolbar>
      <SearchInput
        label="搜索专家"
        inputId="agents-search"
        placeholder="搜索专家…"
        value={p.query}
        onChange={(n) => p.onPatchSearch({ q: n || undefined }, true)}
        className="w-56 min-w-0"
      />
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <FilterPopover activeCount={p.activeFilterCount}>
          <FilterSelect
            label="按生命周期筛选"
            value={p.lifecycle}
            options={LIFECYCLE_OPTS}
            className="w-full"
            onValueChange={(n) => isLifecycle(n) && p.onPatchSearch({ lifecycle: n === 'active' ? undefined : n })}
          />
          <FilterSelect
            label="按启用状态筛选"
            value={p.status}
            options={STATUS_OPTS}
            className="w-full"
            onValueChange={(n) => isStatus(n) && p.onPatchSearch({ status: n === 'enabled' ? undefined : n })}
          />
          {p.hasRoleData && (
            <FilterSelect
              label="按角色筛选"
              value={p.role}
              options={ROLE_OPTS}
              className="w-full"
              onValueChange={(n) =>
                (n === '' || AGENT_ROLES.includes(n as (typeof AGENT_ROLES)[number])) &&
                p.onPatchSearch({ role: n === '' ? undefined : (n as (typeof AGENT_ROLES)[number]) })
              }
            />
          )}
          <FilterSelect
            label="按标签筛选"
            value={p.tag}
            options={p.tagOpts}
            className="w-full"
            onValueChange={(n) => p.onPatchSearch({ tag: n === '' ? undefined : n })}
          />
        </FilterPopover>
        <Button
          variant={p.favoriteOnly ? 'secondary' : 'outline'}
          aria-pressed={p.favoriteOnly}
          onClick={() => p.onPatchSearch({ favorite: p.favoriteOnly ? undefined : '1' })}
        >
          <L.Star data-icon="inline-start" className={p.favoriteOnly ? 'fill-current' : undefined} /> 收藏
        </Button>
        <FilterSelect
          label="专家排序"
          value={p.sort}
          options={SORT_OPTS}
          className="w-32"
          onValueChange={(n) =>
            (n === 'newest' || n === 'name' || n === 'recent') &&
            p.onPatchSearch(
              n === 'recent'
                ? { sort: undefined, order: 'recent' }
                : { order: undefined, sort: n === 'newest' ? undefined : n },
            )
          }
        />
      </div>
    </PageToolbar>
  );
}
