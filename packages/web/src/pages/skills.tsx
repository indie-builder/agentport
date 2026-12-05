import * as SH from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { createMenuController } from '@ui-sdk/react/menu';
import * as I from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import { ConfirmDialog } from '../components/confirm-dialog.js';
import { CrudCollection } from '../components/crud-collection.js';
import type { DataColumn } from '../components/data-table.js';
import { DialogShell } from '../components/dialog-shell.js';
import { DraftGuardDialogs, useDraftGuard } from '../components/draft-guard.js';
import { FilterSelect } from '../components/filter-select.js';
import { FormDialog, FormField, TextareaField } from '../components/form-dialog.js';
import { PageNote } from '../components/page.js';
import { SourceEditor } from '../components/source-editor.js';
import { type EmptyFilterChip, ErrorState, LoadingState } from '../components/states.js';
import { StatusBadge } from '../components/status-badge.js';
import { Button } from '../components/ui/button.js';
import { Dialog } from '../components/ui/dialog.js';
import * as DM from '../components/ui/dropdown-menu.js';
import { Field, FieldError, FieldGroup, FieldLabel } from '../components/ui/field.js';
import { createFileInputController, FileInput } from '../components/ui/file-input.js';
import { Input } from '../components/ui/input.js';
import { defined } from '../components/ui/part-class.js';
import { type ListView, SegmentedToggle } from '../components/view-toggle.js';
import { can } from '../lib/access.js';
import { ApiError } from '../lib/api.js';
import { cn } from '../lib/cn.js';
import { guardedOpenChange, useDialogClose } from '../lib/dialog-guard.js';
import { fieldErrors } from '../lib/form.js';
import { formatTokens } from '../lib/format.js';
import * as Q from '../lib/queries.js';
import { matchesQuery } from '../lib/search.js';
import { compareBySort } from '../lib/sort.js';
import { toast, toastError, toastSuccess } from '../lib/toast.js';
import { useZodForm } from '../lib/use-zod-form.js';

type Skill = SH.Skill;
type SkillRow = SH.SkillWithAgentCount;
type MenuOpts = { danger?: boolean; disabled?: boolean; href?: string; onSelect?: () => void };

const toOpts = <T extends string>(m: Record<T, string>) =>
  (Object.keys(m) as T[]).map((value) => ({ value, label: m[value] }));
const EMPTY_SKILL: SH.SkillInput = { slug: '', name: '', description: '', body: '' };
const EMPTY_FILE = { path: '', content: '' };
const OUT_SM = { variant: 'outline', size: 'sm' } as const;
const USAGE_OPTS = toOpts({ all: '全部技能', bound: '已绑定', unbound: '未绑定' });
const SCOPE_OPTS = toOpts({ internal: '内部', market: '市场' });
const MARKET_VIEWS = toOpts({ 'all-time': '总榜', trending: '趋势', hot: '新热' });
const STATUS_META: Record<Skill['status'], [string, 'outline' | 'warn' | 'success' | 'danger']> = {
  draft: ['草稿', 'outline'],
  pending: ['待审', 'warn'],
  published: ['已发布', 'success'],
  rejected: ['已驳回', 'danger'],
};
const STATUS_OPTS = [
  { value: 'all' as const, label: '全部状态' },
  ...(Object.keys(STATUS_META) as Skill['status'][]).map((value) => ({
    value,
    label: STATUS_META[value][0],
  })),
];
const sStr = z.string();
const skillFormSchema = z
  .object({ slug: sStr, name: sStr, description: sStr, body: sStr })
  .superRefine((values, ctx) => {
    const parsed = SH.skillInputSchema.safeParse(values);
    if (parsed.success) return;
    const seen = new Set<string>();
    for (const issue of parsed.error.issues) {
      const key = String(issue.path[0] ?? 'form');
      if (seen.has(key)) continue;
      seen.add(key);
      ctx.addIssue({
        code: 'custom',
        path: issue.path,
        message: Object.values(fieldErrors([issue]))[0] ?? issue.message,
      });
    }
  });
const skillFileSchema = SH.skillFileInputSchema.extend({
  path: sStr
    .min(1, '不能为空，请填写后再保存')
    .max(200, '最多 200 个字符，请精简后再保存')
    .pipe(SH.skillFileInputSchema.shape.path),
  content: sStr.max(200_000, '最多 200000 个字符，请精简后再保存').default(''),
});
const rejectSchema = z.object({
  note: sStr.trim().min(1, '请填写驳回原因').max(500, '最多 500 个字符'),
});

const shortSrc = (s: string) => s.split('/').slice(0, 2).join('/');
const outBtn = (label: string, onClick: () => void) => (
  <Button {...OUT_SM} onClick={onClick}>
    {label}
  </Button>
);
const statusCell = (s: SkillRow) => (
  <StatusBadge tone={STATUS_META[s.status][1]}>{STATUS_META[s.status][0]}</StatusBadge>
);
const agentsCell = (s: SkillRow) => (s.agentCount > 0 ? `${s.agentCount} 个专家` : '未绑定');
const col = (
  id: string,
  header: string,
  width: string,
  cell: (s: SkillRow) => ReactNode,
  extra?: Partial<DataColumn<SkillRow>>,
): DataColumn<SkillRow> => ({ id, header, width, cell, ...extra });

const BASE_COLS: DataColumn<SkillRow>[] = [
  col(
    'name',
    '名称',
    'minmax(220px,2fr)',
    (s) => (
      <div className="min-w-0">
        <div className="truncate font-medium text-fg" title={s.name}>
          {s.name}
        </div>
        <p className="truncate text-xs text-muted-foreground">{s.description}</p>
        {s.status === 'rejected' && s.reviewNote && (
          <p className="truncate text-xs text-danger" title={s.reviewNote}>
            {`驳回原因：${s.reviewNote}`}
          </p>
        )}
      </div>
    ),
    { locked: true, sortValue: (s) => s.name },
  ),
  col('status', '状态', '96px', statusCell, { sortValue: (s) => s.status }),
  col('agents', '专家', '104px', agentsCell, { numeric: true, sortValue: (s) => s.agentCount }),
  col('source', '来源', 'minmax(120px,1fr)', (s) =>
    s.sourceId ? (
      <span className="block truncate font-mono text-xs text-muted-foreground" title={s.sourceId}>
        {shortSrc(s.sourceId)}
      </span>
    ) : (
      <span className="text-muted-foreground">—</span>
    ),
  ),
];
const skillCardRows = (s: SkillRow) => [
  { label: '专家', value: agentsCell(s) },
  ...(s.sourceId
    ? [{ label: '来源', value: shortSrc(s.sourceId), mono: true, title: s.sourceId }]
    : []),
  ...(s.status === 'rejected' && s.reviewNote
    ? [
        {
          label: '驳回原因',
          value: <span className="text-danger">{s.reviewNote}</span>,
          title: s.reviewNote,
        },
      ]
    : []),
];
const SHORT_EMPTY = {
  variant: 'idle' as const,
  scale: 'inline' as const,
  icon: <I.Search aria-hidden="true" />,
  title: '请至少输入 2 个字符开始检索',
};
const mkChip = (
  key: string,
  label: string,
  value: string | false | undefined,
  onRemove: () => void,
): EmptyFilterChip[] => (value ? [{ key, label, value, onRemove }] : []);
const menuItem = (show: boolean, label: string, Icon: typeof I.Pencil, o: MenuOpts) =>
  show ? (
    <DM.DropdownMenuItem
      key={label}
      {...defined({
        variant: o.danger ? ('destructive' as const) : undefined,
        disabled: o.disabled,
        onSelect: o.onSelect,
        render: o.href ? <a href={o.href}>{label}</a> : undefined,
      })}
    >
      <Icon /> {label}
    </DM.DropdownMenuItem>
  ) : null;

export function SkillsPage() {
  const me = useQuery(Q.meQuery).data;
  const allow = (p: SH.PermissionId) => can(me, p);
  const navigate = useNavigate();
  const search = useSearch({ from: '/_shell/skills' });
  const [scope, query, sort] = [
    search.scope ?? 'internal',
    search.q ?? '',
    search.sort ?? 'newest',
  ];
  const [usage, skillStatus, view] = [
    search.usage ?? 'all',
    search.status,
    (search.view ?? 'cards') as ListView,
  ];
  const skills = Q.useSkills({ status: skillStatus });
  const [dialog, setDialog] = useState<'create' | Skill | null>(null);
  const [deleting, setDeleting] = useState<SkillRow | null>(null);
  const [rejecting, setRejecting] = useState<SkillRow | null>(null);
  const createBtnRef = useRef<HTMLButtonElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const [importCtrl] = useState(createFileInputController);
  const [rowMenu] = useState(() => createMenuController<SkillRow>());
  const importSkill = Q.useImportSkillFile();
  const submitSkill = Q.useSubmitSkill();
  const approveSkill = Q.useApproveSkill();
  const rejectSkill = Q.useRejectSkill();
  const removeSkill = Q.useDeleteSkill();
  const install = Q.useInstallMarketSkill();

  const panelFocus = () =>
    triggerRef.current?.isConnected ? triggerRef.current : createBtnRef.current;
  const patch = (p: Partial<typeof search>, replace = false) =>
    void navigate({ to: '/skills', search: { ...search, ...p }, replace });
  const clearFilters = () => patch({ q: undefined, usage: undefined, status: undefined });
  const openMarket = () =>
    void navigate({
      to: '/skills',
      search: { scope: 'market', ...defined({ sort: search.sort, marketView: search.marketView }) },
    });
  const track = (e: { currentTarget: HTMLElement }) => {
    triggerRef.current = e.currentTarget;
  };
  const openSkill = (s: SkillRow, el: HTMLElement) => {
    triggerRef.current = el;
    setDialog(s);
  };
  const importMd = async (file: File) => {
    if (file.size > SH.MARKDOWN_FILE_MAX_BYTES)
      return toastError(new Error('SKILL.md 不能超过 128 KB，请精简后重试。'));
    try {
      const res = await importSkill.mutateAsync(await file.text());
      toastSuccess(`已导入「${res.skill.name}」`);
      for (const w of res.warnings) toast.info(w);
    } catch (err) {
      toastError(err);
    }
  };
  const runAction = (m: typeof submitSkill, id: string, msg: (name: string) => string) =>
    m.mutate(id, { onSuccess: (x) => toastSuccess(msg(x.name)), onError: toastError });

  const visible = useMemo(() => {
    const term = query.trim().toLocaleLowerCase();
    return (skills.data ?? [])
      .filter(
        (s) =>
          (usage === 'all' || (usage === 'bound' ? s.agentCount > 0 : s.agentCount === 0)) &&
          matchesQuery([s.name, s.slug, s.description, s.body], term),
      )
      .sort((a, b) => compareBySort(a, b, sort));
  }, [skills.data, query, sort, usage]);

  if (scope === 'market' || (!allow('skills.read') && allow('market.read'))) {
    return (
      <MarketSkillsPage skills={skills} install={install} canInstall={allow('market.install')} />
    );
  }

  const chips: EmptyFilterChip[] = [
    ...mkChip('q', '关键词', query.trim(), () => patch({ q: undefined }, true)),
    ...mkChip('status', '状态', skillStatus && STATUS_META[skillStatus][0], () =>
      patch({ status: undefined }),
    ),
    ...mkChip(
      'usage',
      '使用情况',
      usage !== 'all' && (usage === 'bound' ? '已绑定' : '未绑定'),
      () => patch({ usage: undefined }),
    ),
  ];
  const menuBtn = (s: SkillRow) => (
    <DM.DropdownMenuTrigger
      controller={rowMenu}
      payload={s}
      render={
        <Button
          variant="ghost"
          size="icon"
          aria-label={`操作 ${s.name}`}
          onFocus={track}
          onPointerDown={track}
          onClick={track}
        >
          <I.EllipsisVertical />
        </Button>
      }
    />
  );
  const [canCreate, canMarket, busyImp] = [
    allow('skills.create'),
    allow('market.read'),
    importSkill.isPending,
  ];
  const marketBtn = (
    <Button variant="outline" onClick={openMarket}>
      浏览技能市场
    </Button>
  );
  const createBtn = canCreate ? (
    <Button
      ref={createBtnRef}
      onClick={(e) => {
        triggerRef.current = e.currentTarget;
        setDialog('create');
      }}
    >
      <I.Plus data-icon="inline-start" aria-hidden="true" /> 新建技能
    </Button>
  ) : undefined;
  const renderMenu = (s: SkillRow) => {
    const canSub = allow('skills.update') && (s.status === 'draft' || s.status === 'rejected');
    const canRev = allow('skills.review') && s.status === 'pending';
    return (
      <DM.DropdownMenuGroup>
        {menuItem(allow('skills.update'), '编辑', I.Pencil, { onSelect: () => setDialog(s) })}
        {menuItem(
          allow('skills.files.read') && s.status === 'published',
          '导出 SKILL.md',
          I.Download,
          {
            href: `/api/skills/${s.id}/file`,
          },
        )}
        {menuItem(canSub, '提交审核', I.Send, {
          disabled: submitSkill.isPending,
          onSelect: () => runAction(submitSkill, s.id, (n) => `已提交「${n}」审核`),
        })}
        {menuItem(canRev, '批准', I.Check, {
          disabled: approveSkill.isPending,
          onSelect: () => runAction(approveSkill, s.id, (n) => `已发布「${n}」`),
        })}
        {menuItem(canRev, '驳回', I.X, { danger: true, onSelect: () => setRejecting(s) })}
        {menuItem(allow('skills.delete'), '删除', I.Trash2, {
          danger: true,
          onSelect: () => setDeleting(s),
        })}
      </DM.DropdownMenuGroup>
    );
  };
  const moreBtn = (
    <Button
      variant="ghost"
      size="icon"
      aria-label="更多操作"
      disabled={busyImp}
      aria-busy={busyImp}
    >
      <I.EllipsisVertical aria-hidden="true" />
    </Button>
  );
  const onFilePick = (fs: File[], d: { cancel: () => void }) => {
    d.cancel();
    if (fs[0]) void importMd(fs[0]);
  };

  return (
    <CrudCollection
      section="skills"
      search={query}
      onSearchChange={(q) => patch({ q: q || undefined }, true)}
      sort={sort}
      onSortChange={(n) => patch({ sort: n === 'newest' ? undefined : n })}
      count={visible.length}
      countPartial={skills.hasNextPage}
      status={skills.status}
      error={skills.error}
      onRetry={() => void skills.refetch()}
      rows={visible}
      rowKey={(s) => s.id}
      rowLabel={(s) => s.name}
      columns={[
        ...BASE_COLS,
        col('actions', '操作', '56px', menuBtn, { locked: true, align: 'end' }),
      ]}
      tableLabel="技能列表"
      onRowClick={openSkill}
      view={view}
      onViewChange={
        visible.length ? (v) => patch({ view: v === 'cards' ? undefined : v }) : undefined
      }
      leadingFilters={
        <SegmentedToggle
          label="技能来源"
          value="internal"
          options={SCOPE_OPTS}
          onChange={openMarket}
        />
      }
      menuFilters={
        <>
          <FilterSelect
            value={skillStatus ?? 'all'}
            onValueChange={(v) =>
              patch({ status: v === 'all' ? undefined : (v as Skill['status']) })
            }
            options={STATUS_OPTS}
            label="按审核状态筛选"
            className="w-full"
          />
          <FilterSelect
            value={usage}
            onValueChange={(v) =>
              patch({ usage: v === 'all' ? undefined : (v as 'bound' | 'unbound') })
            }
            options={USAGE_OPTS}
            label="按使用情况筛选"
            className="w-full"
          />
        </>
      }
      activeFilterCount={(skillStatus ? 1 : 0) + (usage !== 'all' ? 1 : 0)}
      filterChips={chips}
      onClearFilters={clearFilters}
      headerActions={
        <>
          <FileInput
            controller={importCtrl}
            aria-label="导入技能文件"
            accept=".md,text/markdown,text/plain"
            disabled={busyImp}
            className="contents"
            onValueChange={onFilePick}
          />
          {createBtn}
          {allow('skills.import') && (
            <DM.DropdownMenu>
              <DM.DropdownMenuTrigger render={moreBtn} />
              <DM.DropdownMenuContent align="end" sideOffset={4} className="w-44">
                <DM.DropdownMenuGroup>
                  <DM.DropdownMenuItem
                    disabled={busyImp}
                    aria-busy={busyImp}
                    onSelect={() => importCtrl.open()}
                  >
                    <I.Upload aria-hidden="true" />
                    {busyImp ? '导入中…' : '导入 SKILL.md'}
                  </DM.DropdownMenuItem>
                </DM.DropdownMenuGroup>
              </DM.DropdownMenuContent>
            </DM.DropdownMenu>
          )}
        </>
      }
      card={{
        title: (s) => s.name,
        subtitle: (s) => s.description,
        badge: statusCell,
        actions: menuBtn,
        onClick: openSkill,
        rows: skillCardRows,
      }}
      empty={{
        variant: 'stage',
        scale: 'page',
        specimen: 'skills',
        title: '为专家装配可复用技能',
        description: '通过 SKILL.md 封装工作流、规范与脚本，在多位专家间共享。',
        action: createBtn ?? (canMarket ? marketBtn : undefined),
        secondaryAction: canCreate && canMarket ? marketBtn : undefined,
        footer: !canCreate && !canMarket ? '当前账号没有创建技能或访问市场的权限。' : undefined,
      }}
      filteredEmpty={{
        variant: 'filter',
        scale: 'section',
        title: '没有匹配的技能',
        action: outBtn('清除全部筛选', clearFilters),
      }}
      confirm={
        deleting && {
          open: true,
          title: '删除技能',
          confirmLabel: '删除',
          triggerRef,
          onClose: () => setDeleting(null),
          description:
            deleting.agentCount > 0
              ? `将删除「${deleting.name}」。${deleting.agentCount} 个智能体将失去该技能，需要重新绑定。`
              : `将删除「${deleting.name}」。此操作不可撤销。`,
          onConfirm: async () => {
            await removeSkill.mutateAsync(deleting.id);
            toastSuccess('技能已删除');
          },
        }
      }
      extra={
        <>
          {skills.hasNextPage && (
            <div className="flex justify-center pt-2">
              <Button
                {...OUT_SM}
                disabled={skills.isFetchingNextPage}
                aria-busy={skills.isFetchingNextPage}
                onClick={() => void skills.fetchNextPage()}
              >
                {skills.isFetchingNextPage ? '加载中…' : '加载更多'}
              </Button>
            </div>
          )}
          {dialog && (
            <SkillDialog
              {...defined({ skill: dialog === 'create' ? undefined : dialog })}
              readOnly={dialog !== 'create' && !allow('skills.update')}
              canReadFiles={allow('skills.files.read')}
              canWriteFiles={allow('skills.files.write')}
              finalFocus={panelFocus}
              onClose={() => setDialog(null)}
            />
          )}
          {rejecting && (
            <FormDialog
              onClose={() => setRejecting(null)}
              finalFocus={panelFocus}
              title="驳回技能"
              description={`驳回「${rejecting.name}」，修改后可再次提交审核。`}
              schema={rejectSchema}
              defaultValues={{ note: '' }}
              submitLabel="驳回"
              pendingLabel="提交中…"
              onSubmit={async ({ note }) => {
                await rejectSkill.mutateAsync({ id: rejecting.id, note });
                toastSuccess(`已驳回「${rejecting.name}」`);
              }}
            >
              {({ control }, { pending }) => (
                <TextareaField
                  control={control}
                  name="note"
                  label="驳回原因"
                  required
                  placeholder="说明需要修改的内容"
                  description="会记录在技能审核信息中，最长 500 个字符。"
                  disabled={pending}
                />
              )}
            </FormDialog>
          )}
          <DM.DropdownMenu controller={rowMenu}>
            <DM.DropdownMenuContent align="end" sideOffset={4} className="w-44">
              {({ payload }) => (payload ? renderMenu(payload as SkillRow) : null)}
            </DM.DropdownMenuContent>
          </DM.DropdownMenu>
        </>
      }
    />
  );
}

function MarketSkillsPage({
  skills,
  install,
  canInstall,
}: {
  skills: ReturnType<typeof Q.useSkills>;
  install: ReturnType<typeof Q.useInstallMarketSkill>;
  canInstall: boolean;
}) {
  const navigate = useNavigate();
  const search = useSearch({ from: '/_shell/skills' });
  const view = (search.marketView ?? 'all-time') as SH.MarketView;
  const query = search.q ?? '';
  const term = query.trim();
  const tooShort = term.length === 1;
  const market = Q.useMarketSkills(view, query);
  const installedIds = new Set(
    (skills.data ?? []).map((s) => s.sourceId).filter((id): id is string => id !== null),
  );
  const nav = (next: typeof search, replace = false) =>
    void navigate({ to: '/skills', search: next, replace });
  const clearSearch = () => nav({ ...search, q: undefined }, true);
  const status =
    skills.isPending || (!tooShort && (market.isPending || market.isDebouncing))
      ? 'pending'
      : skills.isError || (!tooShort && market.isError)
        ? 'error'
        : 'success';

  const renderCard = (item: SH.MarketSkill) => {
    const installed = installedIds.has(item.id);
    const pending = install.isPending && install.variables?.id === item.id;
    const aria = installed
      ? `${item.name} 已安装`
      : canInstall
        ? `安装 ${item.name}`
        : `${item.name} 无法安装：当前账户没有安装市场技能的权限`;
    return (
      <div className="flex min-w-0 items-center gap-3 px-2 py-2.5">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-item bg-muted text-muted-foreground">
          <I.Sparkles aria-hidden="true" />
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
          {...OUT_SM}
          disabled={installed || install.isPending || !canInstall}
          aria-busy={pending}
          aria-label={aria}
          title={!installed && !canInstall ? '当前账户没有安装市场技能的权限' : undefined}
          onClick={() => !install.isPending && install.mutate({ id: item.id })}
        >
          {installed ? '已安装' : pending ? '安装中…' : '安装'}
        </Button>
      </div>
    );
  };

  return (
    <CrudCollection
      section="skills"
      search={query}
      onSearchChange={(q) => nav({ ...search, q: q || undefined }, true)}
      count={tooShort ? undefined : (market.data?.length ?? 0)}
      status={status}
      error={skills.isError ? skills.error : market.error}
      onRetry={() => void (skills.isError ? skills.refetch() : market.refetch())}
      loadingRows={8}
      rows={tooShort ? [] : (market.data ?? [])}
      rowKey={(m: SH.MarketSkill) => m.id}
      columns={[]}
      view="cards"
      cardGridClassName="grid-cols-1 gap-x-6 gap-y-0.5 @4xl:grid-cols-2"
      leadingFilters={
        <SegmentedToggle
          label="技能来源"
          value="market"
          options={SCOPE_OPTS}
          onChange={() => nav(search.sort ? { sort: search.sort } : {})}
        />
      }
      filters={
        term === '' && (
          <SegmentedToggle
            label="榜单"
            value={view}
            options={MARKET_VIEWS}
            onChange={(n) => nav({ ...search, marketView: n === 'all-time' ? undefined : n })}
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
              action: outBtn('刷新榜单', () => void market.refetch()),
            }
      }
      filteredEmpty={
        tooShort
          ? SHORT_EMPTY
          : {
              variant: 'filter',
              scale: 'section',
              title: `技能市场未找到「${term}」`,
              action: outBtn('清除搜索', clearSearch),
            }
      }
      filterChips={term && !tooShort ? mkChip('q', '关键词', term, clearSearch) : undefined}
      onClearFilters={clearSearch}
      renderCard={renderCard}
    />
  );
}

function SkillDialog({
  skill,
  readOnly = false,
  canReadFiles = true,
  canWriteFiles = true,
  onClose: onClosed,
  finalFocus,
}: {
  skill?: Skill;
  readOnly?: boolean;
  canReadFiles?: boolean;
  canWriteFiles?: boolean;
  onClose: () => void;
  finalFocus?: () => HTMLElement | null;
}) {
  const dialog = useDialogClose(onClosed);
  const create = Q.useCreateSkill();
  const update = Q.useUpdateSkill();
  const rhf = useZodForm(skillFormSchema, {
    defaultValues: skill
      ? { slug: skill.slug, name: skill.name, description: skill.description, body: skill.body }
      : EMPTY_SKILL,
  });
  const [filesDirty, setFilesDirty] = useState(false);
  const [filesSaving, setFilesSaving] = useState(false);
  const [baseline, setBaseline] = useState(skill?.updatedAt);
  const formId = skill ? 'skill-edit-form' : 'skill-create-form';
  const pending = create.isPending || update.isPending || filesSaving;
  const guard = useDraftGuard(rhf.formState.isDirty || filesDirty, pending, dialog.close);
  const fp = { control: rhf.control, disabled: pending || readOnly };

  const submit = rhf.handleSubmit(async (values) => {
    if (readOnly || pending) return;
    try {
      if (skill) {
        const saved = await update.mutateAsync({
          id: skill.id,
          input: values,
          expectedUpdatedAt: baseline ?? skill.updatedAt,
        });
        toastSuccess('技能已更新');
        rhf.reset(values);
        setBaseline(saved.updatedAt);
        if (!filesDirty) guard.finish();
      } else {
        await create.mutateAsync(values);
        toastSuccess('技能已创建');
        guard.finish();
      }
    } catch (err) {
      if (err instanceof ApiError && err.code === 'CONFLICT_STALE')
        toast.error('配置已被修改，请关闭并重新打开以加载最新版本。');
      else toastError(err);
    }
  });

  return (
    <Dialog
      open={dialog.open}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
      onOpenChange={guardedOpenChange(pending, guard.close)}
    >
      <DialogShell
        title={skill ? (readOnly ? `查看「${skill.name}」` : '编辑技能') : '新建技能'}
        closeDisabled={pending}
        {...defined({ finalFocus })}
        footer={
          <div className={cn('flex justify-end gap-2', pending && 'opacity-80')}>
            <Button variant="outline" onClick={guard.close} disabled={pending}>
              {readOnly ? '关闭' : '取消'}
            </Button>
            {!readOnly && (
              <Button type="submit" form={formId} aria-busy={pending} disabled={pending}>
                {pending ? '保存中…' : '保存'}
              </Button>
            )}
          </div>
        }
      >
        <div className="flex flex-col gap-4">
          <form
            id={formId}
            className="flex flex-col gap-4"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              if (!readOnly) void submit();
            }}
          >
            <FieldGroup className="grid gap-3 sm:grid-cols-2">
              <FormField {...fp} name="name" label="名称" required />
              <FormField
                control={rhf.control}
                name="slug"
                label="Slug"
                required
                mono
                disabled={pending || Boolean(skill)}
                description={skill ? '创建后不可修改。' : undefined}
              />
            </FieldGroup>
            <FormField
              {...fp}
              name="description"
              label="描述"
              required
              placeholder="一句话说明这个技能解决什么问题"
            />
            <FormField
              control={rhf.control}
              name="body"
              label="步骤"
              description="支持 Markdown。"
              disabled={pending}
            >
              {(f, m) => (
                <SourceEditor
                  id={m.id}
                  value={f.value ?? ''}
                  onChange={f.onChange}
                  onBlur={f.onBlur}
                  language="markdown"
                  aria-label="步骤"
                  disabled={pending}
                  readOnly={readOnly}
                  className="min-h-64"
                />
              )}
            </FormField>
          </form>
          {skill && canReadFiles && (
            <SkillFilesEditor
              skillId={skill.id}
              readOnly={!canWriteFiles}
              disabled={pending}
              onDirtyChange={setFilesDirty}
              onSavingChange={setFilesSaving}
            />
          )}
        </div>
        <DraftGuardDialogs
          guard={guard}
          draft="技能内容与支持文件草稿会丢失。"
          closeDraft="技能内容与未添加完的支持文件会丢失。"
          pending={pending}
        />
      </DialogShell>
    </Dialog>
  );
}

type FileConfirm = { kind: 'switch'; run: () => void } | { kind: 'delete'; path: string };

function SkillFilesEditor({
  skillId,
  readOnly,
  disabled,
  onDirtyChange,
  onSavingChange,
}: {
  skillId: string;
  readOnly: boolean;
  disabled: boolean;
  onDirtyChange: (d: boolean) => void;
  onSavingChange: (s: boolean) => void;
}) {
  const files = Q.useSkillFiles(skillId, true);
  const writeFile = Q.useWriteSkillFile(skillId);
  const deleteFile = Q.useDeleteSkillFile(skillId);
  const rhf = useZodForm(skillFileSchema, { defaultValues: EMPTY_FILE });
  const error = rhf.formState.errors.path?.message ?? rhf.formState.errors.content?.message ?? '';
  const [editingPath, setEditingPath] = useState<string | null>(null);
  const [savingFile, setSavingFile] = useState(false);
  const [confirm, setConfirm] = useState<FileConfirm | null>(null);
  const busy = savingFile || writeFile.isPending || deleteFile.isPending;
  const pending = disabled || busy;
  useEffect(() => onDirtyChange(rhf.formState.isDirty), [rhf.formState.isDirty, onDirtyChange]);
  useEffect(() => onSavingChange(busy), [busy, onSavingChange]);

  const resetTo = (path: string | null, values = EMPTY_FILE) => {
    if (pending) return;
    const run = () => {
      setEditingPath(path);
      rhf.reset(values);
    };
    if (rhf.formState.isDirty) setConfirm({ kind: 'switch', run });
    else run();
  };
  const save = rhf.handleSubmit(async (values) => {
    if (readOnly || pending) return;
    setSavingFile(true);
    try {
      await writeFile.mutateAsync(values);
      if ((await files.refetch()).isError)
        return toastError(new Error('支持文件已保存，但列表刷新失败，请重试。'));
      rhf.reset(editingPath ? values : EMPTY_FILE);
      toastSuccess(editingPath ? '支持文件已保存' : '已添加支持文件');
    } catch (err) {
      toastError(err);
    } finally {
      setSavingFile(false);
    }
  });
  const onConfirm = async () => {
    if (!confirm) return;
    if (confirm.kind === 'switch') return confirm.run();
    if (readOnly) return;
    await deleteFile.mutateAsync(confirm.path);
    if (editingPath === confirm.path) {
      setEditingPath(null);
      rhf.reset(EMPTY_FILE);
    }
    toastSuccess('已删除支持文件');
  };
  const isSw = confirm?.kind === 'switch';

  return (
    <Field className="gap-1.5">
      <FieldLabel htmlFor="skill-file-path">支持文件</FieldLabel>
      {files.isPending && <LoadingState rows={1} />}
      {files.isError && <ErrorState error={files.error} onRetry={() => void files.refetch()} />}
      {Boolean(files.data?.length) && (
        <ul className="flex flex-col gap-1">
          {files.data?.map((f) => (
            <li key={f.id} className="flex items-start justify-between gap-2">
              <Button
                type="button"
                variant="ghost"
                size="none"
                aria-label={`${readOnly ? '查看' : '编辑'}支持文件 ${f.path}`}
                aria-pressed={editingPath === f.path}
                title={f.path}
                disabled={pending || files.isError}
                className="min-w-0 flex-1 justify-start text-left whitespace-normal break-all"
                onClick={() => resetTo(f.path, { path: f.path, content: f.content })}
              >
                <span className="min-w-0 px-1 py-0.5 font-mono text-xs break-all">{f.path}</span>
              </Button>
              {!readOnly && (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`删除支持文件 ${f.path}`}
                  disabled={pending}
                  onClick={() => setConfirm({ kind: 'delete', path: f.path })}
                >
                  <I.Trash2 />
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-col gap-2 rounded-item border border-line p-2">
        <Input
          {...rhf.register('path', { setValueAs: (v: string) => v.trim() })}
          id="skill-file-path"
          placeholder="scripts/run.sh 或 references/api.md"
          readOnly={readOnly || editingPath !== null}
          disabled={pending}
          aria-invalid={Boolean(error)}
          className="font-mono text-xs"
        />
        <Controller
          control={rhf.control}
          name="content"
          render={({ field }) => (
            <SourceEditor
              id="skill-file-content"
              value={field.value ?? ''}
              onChange={field.onChange}
              onBlur={field.onBlur}
              language="text"
              aria-label="文件内容"
              aria-invalid={Boolean(error)}
              aria-describedby={error ? 'skill-file-path-error' : undefined}
              disabled={pending}
              readOnly={readOnly}
            />
          )}
        />
        {error && <FieldError id="skill-file-path-error">{error}</FieldError>}
        {!readOnly && (
          <div className="flex justify-end gap-2">
            {editingPath && (
              <Button {...OUT_SM} type="button" disabled={pending} onClick={() => resetTo(null)}>
                新建文件
              </Button>
            )}
            <Button type="button" size="sm" disabled={pending} onClick={() => void save()}>
              {busy ? '处理中…' : editingPath ? '保存文件' : '添加文件'}
            </Button>
          </div>
        )}
      </div>
      <ConfirmDialog
        open={confirm !== null}
        onClose={() => setConfirm(null)}
        confirmDisabled={pending}
        onConfirm={onConfirm}
        title={isSw ? '放弃未保存的文件更改？' : '删除支持文件'}
        description={
          isSw
            ? '切换文件或新建会丢失当前编辑内容。'
            : `将删除「${confirm?.kind === 'delete' ? confirm.path : ''}」。此操作不可撤销。`
        }
        confirmLabel={isSw ? '放弃更改' : '删除文件'}
      />
    </Field>
  );
}
