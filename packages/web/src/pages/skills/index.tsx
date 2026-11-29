import { MARKDOWN_FILE_MAX_BYTES, type Skill, type SkillWithAgentCount } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { createMenuController, type MenuController } from '@ui-sdk/react/menu';
import {
  Check,
  Download,
  EllipsisVertical,
  Pencil,
  Plus,
  Send,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { FilterSelect } from '../../components/filter-select.js';
import {
  ActionConfirm,
  EntityCard,
  ListStateBoundary,
  MappedStatusBadge,
  type StatusMapEntry,
  useActionConfirm,
} from '../../components/list-scaffold.js';
import { RecordRows } from '../../components/record-rows.js';
import { ResourcePage } from '../../components/resource-page.js';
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
  useSkills,
  useSubmitSkill,
} from '../../lib/queries.js';
import { buildFilterChips, matchesQuery, patchSearch } from '../../lib/search.js';
import { compareBySort } from '../../lib/sort.js';
import { toast, toastError, toastSuccess } from '../../lib/toast.js';
import { RejectSkillDialog, SkillDialog } from './dialogs.js';
import { MarketSkillsTab, skillScopeOptions } from './market-skills-tab.js';

const usageOptions = [
  { value: 'all', label: '全部技能' },
  { value: 'bound', label: '已绑定' },
  { value: 'unbound', label: '未绑定' },
];

const statusOptions = [
  { value: 'all', label: '全部状态' },
  { value: 'draft', label: '草稿' },
  { value: 'pending', label: '待审' },
  { value: 'published', label: '已发布' },
  { value: 'rejected', label: '已驳回' },
];

const SKILL_STATUS_MAP: Record<Skill['status'], StatusMapEntry> = {
  draft: { label: '草稿', tone: 'outline' },
  pending: { label: '待审', tone: 'warn' },
  published: { label: '已发布', tone: 'success' },
  rejected: { label: '已驳回', tone: 'danger' },
};

function SkillMenuTrigger({
  skill,
  menu,
  onTrigger,
}: {
  skill: SkillWithAgentCount;
  menu: MenuController<SkillWithAgentCount>;
  onTrigger: (el: HTMLElement) => void;
}) {
  return (
    <DropdownMenuTrigger
      controller={menu}
      payload={skill}
      render={
        <Button
          variant="ghost"
          size="icon"
          aria-label={`操作 ${skill.name}`}
          onFocus={(e) => onTrigger(e.currentTarget)}
          onPointerDown={(e) => onTrigger(e.currentTarget)}
          onClick={(e) => onTrigger(e.currentTarget)}
        >
          <EllipsisVertical />
        </Button>
      }
    />
  );
}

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
  const [rejecting, setRejecting] = useState<SkillWithAgentCount | null>(null);
  const createButtonRef = useRef<HTMLButtonElement>(null);
  const actionTriggerRef = useRef<HTMLElement | null>(null);
  const [importController] = useState(createFileInputController);
  const [rowMenu] = useState(() => createMenuController<SkillWithAgentCount>());
  const importSkill = useImportSkillFile();
  const submitSkill = useSubmitSkill();
  const approveSkill = useApproveSkill();
  const deleteSkill = useDeleteSkill();

  const deleteConfirm = useActionConfirm<SkillWithAgentCount>(async (skill) => {
    await deleteSkill.mutateAsync(skill.id);
    toastSuccess('技能已删除');
  });

  const panelFocus = () =>
    actionTriggerRef.current?.isConnected ? actionTriggerRef.current : createButtonRef.current;
  const setFilter = (patch: Parameters<typeof patchSearch<typeof search>>[1], replace = false) =>
    void navigate({ to: '/skills', search: patchSearch(search, patch), replace });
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
    return <MarketSkillsTab skills={skills} canInstall={canInstallMarket} />;
  }

  const activeFilters = buildFilterChips([
    Boolean(query.trim()) && {
      key: 'q',
      label: '关键词',
      value: query.trim(),
      onRemove: () => setFilter({ q: undefined }, true),
    },
    skillStatus && {
      key: 'status',
      label: '状态',
      value: SKILL_STATUS_MAP[skillStatus].label,
      onRemove: () => setFilter({ status: undefined }),
    },
    usage !== 'all' && {
      key: 'usage',
      label: '使用情况',
      value: usage === 'bound' ? '已绑定' : '未绑定',
      onRemove: () => setFilter({ usage: undefined }),
    },
  ]);

  const inspectSkill = (skill: Skill, el: HTMLElement) => {
    actionTriggerRef.current = el;
    setEditing(skill);
  };

  return (
    <ResourcePage
      section="skills"
      query={query}
      onQueryChange={(next) => setFilter({ q: next || undefined }, true)}
      sort={sort}
      onSortChange={(next) => setFilter({ sort: next === 'newest' ? undefined : next })}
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
            onValueChange={(next) =>
              setFilter({ status: next === 'all' ? undefined : (next as Skill['status']) })
            }
            options={statusOptions}
            label="按审核状态筛选"
            className="w-full"
          />
          <FilterSelect
            value={usage}
            onValueChange={(next) =>
              setFilter({ usage: next === 'all' ? undefined : (next as 'bound' | 'unbound') })
            }
            options={usageOptions}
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
                onChange={(next) => setFilter({ view: next === 'cards' ? undefined : next })}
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
        {view !== 'cards' ? (
          <ul className="divide-y divide-line border-y">
            {visibleSkills.map((skill) => (
              <li
                key={skill.id}
                className="flex min-h-14 items-center gap-4 py-2 transition-colors duration-150 ease-out-soft hover:bg-hover"
              >
                <div className="min-w-0 flex-1">
                  <Button
                    variant="ghost"
                    size="none"
                    aria-label={`查看技能 ${skill.name}`}
                    className="w-full min-w-0 justify-start text-left"
                    onClick={(e) => inspectSkill(skill, e.currentTarget)}
                  >
                    <span className="truncate text-base" title={skill.name}>
                      {skill.name}
                    </span>
                  </Button>
                  <p className="truncate text-sm text-muted-foreground">{skill.description}</p>
                  {skill.status === 'rejected' && skill.reviewNote ? (
                    <p className="truncate text-sm text-danger" title={skill.reviewNote}>
                      {`驳回原因：${skill.reviewNote}`}
                    </p>
                  ) : null}
                </div>
                <MappedStatusBadge value={skill.status} map={SKILL_STATUS_MAP} />
                <span className="shrink-0 text-sm tabular-nums text-muted-foreground">
                  {skill.agentCount > 0 ? `${skill.agentCount} 个专家` : '未绑定'}
                </span>
                {skill.sourceId ? (
                  <span
                    className="max-w-48 shrink-0 truncate text-sm text-muted-foreground"
                    title={skill.sourceId}
                  >
                    {skill.sourceId.split('/').slice(0, 2).join('/')}
                  </span>
                ) : null}
                <SkillMenuTrigger
                  skill={skill}
                  menu={rowMenu}
                  onTrigger={(el) => {
                    actionTriggerRef.current = el;
                  }}
                />
              </li>
            ))}
          </ul>
        ) : (
          <ul
            aria-label="技能列表"
            className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,288px),1fr))] gap-4 pt-2"
          >
            {visibleSkills.map((skill) => (
              <li key={skill.id} className="min-w-0">
                <EntityCard
                  title={
                    <Button
                      variant="ghost"
                      size="none"
                      aria-label={`查看技能 ${skill.name}`}
                      className="w-full min-w-0 justify-start text-left"
                      onClick={(e) => inspectSkill(skill, e.currentTarget)}
                    >
                      <span className="block min-w-0 truncate" title={skill.name}>
                        {skill.name}
                      </span>
                    </Button>
                  }
                  titleAttr={skill.name}
                  badge={<MappedStatusBadge value={skill.status} map={SKILL_STATUS_MAP} />}
                  action={
                    <SkillMenuTrigger
                      skill={skill}
                      menu={rowMenu}
                      onTrigger={(el) => {
                        actionTriggerRef.current = el;
                      }}
                    />
                  }
                >
                  <p className="line-clamp-2 break-words text-sm text-muted-foreground">
                    {skill.description}
                  </p>
                  {skill.status === 'rejected' && skill.reviewNote ? (
                    <p
                      className="line-clamp-2 break-words text-sm text-danger"
                      title={skill.reviewNote}
                    >
                      {`驳回原因：${skill.reviewNote}`}
                    </p>
                  ) : null}
                  <RecordRows
                    rows={[
                      {
                        label: '专家',
                        value: skill.agentCount > 0 ? `${skill.agentCount} 个专家` : '未绑定',
                      },
                      ...(skill.sourceId
                        ? [
                            {
                              label: '来源',
                              value: skill.sourceId.split('/').slice(0, 2).join('/'),
                              mono: true,
                              title: skill.sourceId,
                            },
                          ]
                        : []),
                    ]}
                  />
                </EntityCard>
              </li>
            ))}
          </ul>
        )}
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
      <ActionConfirm
        state={deleteConfirm}
        title="删除技能"
        description={(skill) =>
          skill.agentCount > 0
            ? `将删除「${skill.name}」。${skill.agentCount} 个智能体将失去该技能，需要重新绑定。`
            : `将删除「${skill.name}」。此操作不可撤销。`
        }
      />
      {rejecting ? (
        <RejectSkillDialog
          skill={rejecting}
          finalFocus={panelFocus}
          onClose={() => setRejecting(null)}
        />
      ) : null}
      <DropdownMenu controller={rowMenu}>
        <DropdownMenuContent align="end" sideOffset={4} className="w-44">
          {(state) => {
            const skill = state.payload as SkillWithAgentCount | undefined;
            if (!skill) return null;
            return (
              <DropdownMenuGroup>
                {canUpdateSkill ? (
                  <DropdownMenuItem onSelect={() => setEditing(skill)}>
                    <Pencil /> 编辑
                  </DropdownMenuItem>
                ) : null}
                {canReadSkillFiles && skill.status === 'published' ? (
                  <DropdownMenuItem render={<a href={`/api/skills/${skill.id}/file`} />}>
                    <Download /> 导出 SKILL.md
                  </DropdownMenuItem>
                ) : null}
                {canUpdateSkill && (skill.status === 'draft' || skill.status === 'rejected') ? (
                  <DropdownMenuItem
                    disabled={submitSkill.isPending}
                    onSelect={() =>
                      submitSkill.mutate(skill.id, {
                        onSuccess: (saved) => toastSuccess(`已提交「${saved.name}」审核`),
                        onError: toastError,
                      })
                    }
                  >
                    <Send /> 提交审核
                  </DropdownMenuItem>
                ) : null}
                {canReviewSkill && skill.status === 'pending' ? (
                  <>
                    <DropdownMenuItem
                      disabled={approveSkill.isPending}
                      onSelect={() =>
                        approveSkill.mutate(skill.id, {
                          onSuccess: (saved) => toastSuccess(`已发布「${saved.name}」`),
                          onError: toastError,
                        })
                      }
                    >
                      <Check /> 批准
                    </DropdownMenuItem>
                    <DropdownMenuItem variant="destructive" onSelect={() => setRejecting(skill)}>
                      <X /> 驳回
                    </DropdownMenuItem>
                  </>
                ) : null}
                {canDeleteSkill ? (
                  <DropdownMenuItem variant="destructive" onSelect={() => deleteConfirm.ask(skill)}>
                    <Trash2 /> 删除
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuGroup>
            );
          }}
        </DropdownMenuContent>
      </DropdownMenu>
    </ResourcePage>
  );
}
