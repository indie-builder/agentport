import { MARKDOWN_FILE_MAX_BYTES, type Skill, type SkillWithAgentCount } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { createMenuController } from '@ui-sdk/react/menu';
import { EllipsisVertical, Plus, Upload } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { FilterSelect } from '../../components/filter-select.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { ResourcePage } from '../../components/resource-page.js';
import type { EmptyFilterChip } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { createFileInputController, FileInput } from '../../components/ui/file-input.js';
import { type ListView, SegmentedToggle, ViewToggle } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import {
  meQuery,
  useApproveSkill,
  useDeleteSkill,
  useImportSkillFile,
  useInstallMarketSkill,
  useSkills,
  useSubmitSkill,
} from '../../lib/queries.js';
import { matchesQuery } from '../../lib/search.js';
import { compareBySort } from '../../lib/sort.js';
import { toast, toastError, toastSuccess } from '../../lib/toast.js';
import { MarketSkillsTab } from './market-skills-tab.js';
import { RejectSkillDialog, SkillDialog } from './skill-dialog.js';
import {
  DeleteSkillConfirm,
  SKILL_STATUS_MAP,
  SkillListViews,
  SkillRowDropdown,
  skillScopeOptions,
  skillStatusOptions,
  skillUsageOptions,
} from './skill-list-views.js';

export function SkillsPage() {
  const me = useQuery(meQuery);
  const canReadSkills = can(me.data, 'skills.read');
  const canReadMarket = can(me.data, 'market.read');
  const canCreateSkill = can(me.data, 'skills.create');
  const canUpdateSkill = can(me.data, 'skills.update');
  const canDeleteSkill = can(me.data, 'skills.delete');
  const canReviewSkill = can(me.data, 'skills.review');
  const canImportSkill = can(me.data, 'skills.import');
  const canReadSkillFiles = can(me.data, 'skills.files.read');
  const canWriteSkillFiles = can(me.data, 'skills.files.write');
  const canInstallMarket = can(me.data, 'market.install');

  const navigate = useNavigate();
  const search = useSearch({ from: '/_shell/skills' });
  const scope = search.scope ?? 'internal';
  const query = search.q ?? '';
  const sort = search.sort ?? 'newest';
  const usage = search.usage ?? 'all';
  const skillStatus = search.status;
  const view: ListView = search.view ?? 'cards';
  const skills = useSkills({ status: skillStatus });

  const [editing, setEditing] = useState<Skill | null>(null);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<SkillWithAgentCount | null>(null);
  const [rejecting, setRejecting] = useState<SkillWithAgentCount | null>(null);
  const createButtonRef = useRef<HTMLButtonElement>(null);
  const actionTriggerRef = useRef<HTMLElement | null>(null);
  const [importController] = useState(createFileInputController);
  const [rowMenu] = useState(() => createMenuController<SkillWithAgentCount>());
  const importSkill = useImportSkillFile();
  const submitSkill = useSubmitSkill();
  const approveSkill = useApproveSkill();
  const install = useInstallMarketSkill();
  const deleteSkill = useDeleteSkill();

  const panelFocus = () =>
    actionTriggerRef.current?.isConnected ? actionTriggerRef.current : createButtonRef.current;
  const setFilter = (
    patch: {
      q?: string | undefined;
      usage?: 'bound' | 'unbound' | undefined;
      status?: Skill['status'] | undefined;
    },
    replace = false,
  ) => void navigate({ to: '/skills', search: { ...search, ...patch }, replace });
  const openMarket = () =>
    void navigate({
      to: '/skills',
      search: {
        scope: 'market',
        ...(search.sort ? { sort: search.sort } : {}),
        ...(search.marketView ? { marketView: search.marketView } : {}),
      },
    });

  const visibleSkills = useMemo(() => {
    const term = query.trim().toLocaleLowerCase();
    return (skills.data ?? [])
      .filter(
        (s) =>
          (usage === 'all' || (usage === 'bound' ? s.agentCount > 0 : s.agentCount === 0)) &&
          matchesQuery([s.name, s.slug, s.description, s.body], term),
      )
      .sort((a, b) => compareBySort(a, b, sort));
  }, [skills.data, query, sort, usage]);

  if (scope === 'market' || (!canReadSkills && canReadMarket)) {
    return <MarketSkillsTab skills={skills} install={install} canInstall={canInstallMarket} />;
  }

  const activeFilters: EmptyFilterChip[] = [
    ...(query.trim()
      ? [
          {
            key: 'q',
            label: '关键词',
            value: query.trim(),
            onRemove: () => setFilter({ q: undefined }, true),
          },
        ]
      : []),
    ...(skillStatus
      ? [
          {
            key: 'status',
            label: '状态',
            value: SKILL_STATUS_MAP[skillStatus].label,
            onRemove: () => setFilter({ status: undefined }),
          },
        ]
      : []),
    ...(usage !== 'all'
      ? [
          {
            key: 'usage',
            label: '使用情况',
            value: usage === 'bound' ? '已绑定' : '未绑定',
            onRemove: () => setFilter({ usage: undefined }),
          },
        ]
      : []),
  ];

  return (
    <ResourcePage
      section="skills"
      query={query}
      onQueryChange={(next) => setFilter({ q: next || undefined }, true)}
      sort={sort}
      onSortChange={(next) =>
        void navigate({
          to: '/skills',
          search: { ...search, sort: next === 'newest' ? undefined : next },
        })
      }
      count={visibleSkills.length}
      countPartial={skills.hasNextPage}
      status={skills.status}
      leadingFilters={
        <SegmentedToggle
          label="技能来源"
          value="internal"
          options={skillScopeOptions}
          onChange={openMarket}
        />
      }
      menuFilters={
        <>
          <FilterSelect
            value={skillStatus ?? 'all'}
            onValueChange={(next) => {
              if (next === 'all') setFilter({ status: undefined });
              else if (
                next === 'draft' ||
                next === 'pending' ||
                next === 'published' ||
                next === 'rejected'
              )
                setFilter({ status: next });
            }}
            options={skillStatusOptions}
            label="按审核状态筛选"
            className="w-full"
          />
          <FilterSelect
            value={usage}
            onValueChange={(next) => {
              if (next === 'all' || next === 'bound' || next === 'unbound')
                setFilter({ usage: next === 'all' ? undefined : next });
            }}
            options={skillUsageOptions}
            label="按使用情况筛选"
            className="w-full"
          />
        </>
      }
      activeFilterCount={(skillStatus === undefined ? 0 : 1) + (usage === 'all' ? 0 : 1)}
      actions={
        <>
          <FileInput
            controller={importController}
            aria-label="导入技能文件"
            accept=".md,text/markdown,text/plain"
            disabled={importSkill.isPending}
            className="contents"
            onValueChange={async (files, details) => {
              details.cancel();
              const file = files[0];
              if (!file) return;
              if (file.size > MARKDOWN_FILE_MAX_BYTES) {
                toastError(new Error('SKILL.md 不能超过 128 KB，请精简后重试。'));
                return;
              }
              try {
                const res = await importSkill.mutateAsync(await file.text());
                toastSuccess(`已导入「${res.skill.name}」`);
                for (const warning of res.warnings) toast.info(warning);
              } catch (err) {
                toastError(err);
              }
            }}
          />
          {canCreateSkill ? (
            <Button
              ref={createButtonRef}
              onClick={(e) => {
                actionTriggerRef.current = e.currentTarget;
                setCreating(true);
              }}
            >
              <Plus data-icon="inline-start" aria-hidden="true" /> 新建技能
            </Button>
          ) : null}
          {canImportSkill ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="更多操作"
                    disabled={importSkill.isPending}
                    aria-busy={importSkill.isPending}
                  >
                    <EllipsisVertical aria-hidden="true" />
                  </Button>
                }
              />
              <DropdownMenuContent align="end" sideOffset={4} className="w-44">
                <DropdownMenuGroup>
                  <DropdownMenuItem
                    disabled={importSkill.isPending}
                    aria-busy={importSkill.isPending}
                    onSelect={() => importController.open()}
                  >
                    <Upload aria-hidden="true" />
                    {importSkill.isPending ? '导入中…' : '导入 SKILL.md'}
                  </DropdownMenuItem>
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </>
      }
      {...(visibleSkills.length > 0
        ? {
            toolbarActions: (
              <ViewToggle
                value={view}
                onChange={(next) =>
                  void navigate({
                    to: '/skills',
                    search: { ...search, view: next === 'cards' ? undefined : next },
                  })
                }
              />
            ),
          }
        : {})}
    >
      <ListStateBoundary
        isLoading={skills.isPending}
        error={skills.error}
        onRetry={() => void skills.refetch()}
        loadingRows={4}
        isEmpty={Boolean(skills.data) && visibleSkills.length === 0}
        isFiltered={(skills.data?.length ?? 0) > 0}
        activeFilters={activeFilters}
        onClearFilters={() => setFilter({ q: undefined, usage: undefined, status: undefined })}
        filteredEmpty={{ title: '没有匹配的技能' }}
        empty={{
          scale: 'page',
          specimen: 'skills',
          title: '为专家装配可复用技能',
          description: '通过 SKILL.md 封装工作流、规范与脚本，在多位专家间共享。',
          action: canCreateSkill ? (
            <Button
              onClick={(e) => {
                actionTriggerRef.current = e.currentTarget;
                setCreating(true);
              }}
            >
              <Plus data-icon="inline-start" aria-hidden="true" /> 新建技能
            </Button>
          ) : canReadMarket ? (
            <Button variant="outline" onClick={openMarket}>
              浏览技能市场
            </Button>
          ) : undefined,
          secondaryAction:
            canCreateSkill && canReadMarket ? (
              <Button variant="outline" onClick={openMarket}>
                浏览技能市场
              </Button>
            ) : undefined,
          footer:
            !canCreateSkill && !canReadMarket
              ? '当前账号没有创建技能或访问市场的权限。'
              : undefined,
        }}
      >
        <SkillListViews
          skills={visibleSkills}
          view={view}
          rowMenu={rowMenu}
          onInspect={(skill, el) => {
            actionTriggerRef.current = el;
            setEditing(skill);
          }}
          onTrigger={(el) => {
            actionTriggerRef.current = el;
          }}
        />
      </ListStateBoundary>

      {skills.hasNextPage ? (
        <div className="flex justify-center pt-2">
          <Button
            variant="outline"
            size="sm"
            disabled={skills.isFetchingNextPage}
            aria-busy={skills.isFetchingNextPage}
            onClick={() => void skills.fetchNextPage()}
          >
            {skills.isFetchingNextPage ? '加载中…' : '加载更多'}
          </Button>
        </div>
      ) : null}

      {creating || editing ? (
        <SkillDialog
          {...(editing ? { skill: editing, readOnly: !canUpdateSkill } : {})}
          canReadFiles={canReadSkillFiles}
          canWriteFiles={canWriteSkillFiles}
          finalFocus={panelFocus}
          onClose={() => {
            setCreating(false);
            setEditing(null);
          }}
        />
      ) : null}
      <DeleteSkillConfirm
        skill={deleting}
        finalFocus={panelFocus}
        onClose={() => setDeleting(null)}
        onConfirm={async (id) => {
          await deleteSkill.mutateAsync(id);
          toastSuccess('技能已删除');
        }}
      />
      {rejecting ? (
        <RejectSkillDialog
          skill={rejecting}
          finalFocus={panelFocus}
          onClose={() => setRejecting(null)}
        />
      ) : null}
      <SkillRowDropdown
        controller={rowMenu}
        canUpdate={canUpdateSkill}
        canReadFiles={canReadSkillFiles}
        canReview={canReviewSkill}
        canDelete={canDeleteSkill}
        submitPending={submitSkill.isPending}
        approvePending={approveSkill.isPending}
        onEdit={setEditing}
        onSubmit={(s) =>
          submitSkill.mutate(s.id, {
            onSuccess: (saved) => toastSuccess(`已提交「${saved.name}」审核`),
            onError: toastError,
          })
        }
        onApprove={(s) =>
          approveSkill.mutate(s.id, {
            onSuccess: (saved) => toastSuccess(`已发布「${saved.name}」`),
            onError: toastError,
          })
        }
        onReject={setRejecting}
        onDelete={setDeleting}
      />
    </ResourcePage>
  );
}
