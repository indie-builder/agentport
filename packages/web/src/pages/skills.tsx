import { MARKDOWN_FILE_MAX_BYTES } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import * as I from 'lucide-react';
import { useMemo, useRef, useState } from 'react';

import * as CC from '../components/crud-collection.js';
import type { DataColumn } from '../components/data-table.js';
import { FilterSelect } from '../components/filter-select.js';
import { FormDialog, TextareaField } from '../components/form-dialog.js';
import { StatusBadge } from '../components/status-badge.js';
import { Button } from '../components/ui/button.js';
import * as DM from '../components/ui/dropdown-menu.js';
import { createFileInputController, FileInput } from '../components/ui/file-input.js';
import { defined } from '../components/ui/part-class.js';
import { type ListView, SegmentedToggle } from '../components/view-toggle.js';
import { can } from '../lib/access.js';
import type { PermissionId, Skill } from '../lib/api.js';
import { useTriggerFocus } from '../lib/dialog-guard.js';
import * as Q from '../lib/queries.js';
import { matchesQuery } from '../lib/search.js';
import { compareBySort } from '../lib/sort.js';
import { toast, toastError, toastSuccess } from '../lib/toast.js';
import { MarketSkillsPage } from './skills/market-skills-page.js';
import {
  rejectSchema,
  rowAction,
  SCOPE_OPTS,
  type SkillRow,
  STATUS_META,
  STATUS_OPTS,
  USAGE_OPTS,
} from './skills/shared.js';
import { SkillDialog } from './skills/skill-dialog.js';

const nameCell = (s: SkillRow) => (
  <div className="min-w-0">
    <div className="truncate font-medium text-fg" title={s.name}>
      {s.name}
    </div>
    <p className="truncate text-xs text-muted-foreground">{s.description}</p>
    {s.status === 'rejected' && s.reviewNote && (
      <p className="truncate text-xs text-danger" title={s.reviewNote}>{`驳回原因：${s.reviewNote}`}</p>
    )}
  </div>
);

const srcCell = (s: SkillRow) =>
  s.sourceId ? (
    <span className="block truncate font-mono text-xs text-muted-foreground" title={s.sourceId}>
      {s.sourceId.split('/').slice(0, 2).join('/')}
    </span>
  ) : (
    <span className="text-muted-foreground">—</span>
  );

const statusCell = (s: SkillRow) => (
  <StatusBadge tone={STATUS_META[s.status][1]}>{STATUS_META[s.status][0]}</StatusBadge>
);

const agentCell = (s: SkillRow) => (s.agentCount > 0 ? `${s.agentCount} 个专家` : '未绑定');

const BASE_COLS: DataColumn<SkillRow>[] = [
  CC.col('name', '名称', nameCell, { width: 'minmax(220px,2fr)', locked: true, sortValue: (s) => s.name }),
  CC.col('status', '状态', statusCell, { width: '96px', sortValue: (s) => s.status }),
  CC.col('agents', '专家', agentCell, { width: '104px', numeric: true, sortValue: (s) => s.agentCount }),
  CC.col('source', '来源', srcCell, { width: 'minmax(120px,1fr)' }),
];

export function SkillsPage() {
  const me = useQuery(Q.meQuery).data;
  const allow = (p: PermissionId) => can(me, p);
  const navigate = useNavigate();
  const search = useSearch({ from: '/_shell/skills' });
  const scope = search.scope ?? 'internal';
  const query = search.q ?? '';
  const sort = search.sort ?? 'newest';
  const usage = search.usage ?? 'all';
  const skillStatus = search.status;
  const view = (search.view ?? 'cards') as ListView;

  const skills = Q.useSkills({ status: skillStatus });
  const [dialog, setDialog] = useState<'create' | Skill | null>(null);
  const [deleting, setDeleting] = useState<SkillRow | null>(null);
  const [rejecting, setRejecting] = useState<SkillRow | null>(null);
  const createBtnRef = useRef<HTMLButtonElement>(null);
  const focus = useTriggerFocus(createBtnRef);
  const [importCtrl] = useState(createFileInputController);
  const rowMenu = CC.useRowActionsMenu<SkillRow>();
  const importSkill = Q.useImportSkillFile();
  const submitSkill = Q.useSubmitSkill();
  const approveSkill = Q.useApproveSkill();
  const rejectSkill = Q.useRejectSkill();
  const removeSkill = Q.useDeleteSkill();
  const install = Q.useInstallMarketSkill();

  const patch = (p: Partial<typeof search>, replace = false) =>
    void navigate({ to: '/skills', search: { ...search, ...p }, replace });
  const clearFilters = () => patch({ q: undefined, usage: undefined, status: undefined });
  const openMarket = () =>
    void navigate({
      to: '/skills',
      search: { scope: 'market', ...defined({ sort: search.sort, marketView: search.marketView }) },
    });
  const importMd = async (file: File) => {
    if (file.size > MARKDOWN_FILE_MAX_BYTES) return toastError(new Error('SKILL.md 不能超过 128 KB，请精简后重试。'));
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

  const allSkills = useMemo(() => skills.data ?? [], [skills.data]);
  const visible = useMemo(() => {
    const term = query.trim().toLocaleLowerCase();
    return allSkills
      .filter(
        (s) =>
          (usage === 'all' || (usage === 'bound' ? s.agentCount > 0 : s.agentCount === 0)) &&
          matchesQuery([s.name, s.slug, s.description, s.body], term),
      )
      .sort((a, b) => compareBySort(a, b, sort));
  }, [allSkills, query, sort, usage]);

  const drainSkills = Boolean(query.trim() || usage !== 'all' || sort !== 'newest');
  const drainKey = JSON.stringify([scope, skillStatus ?? 'all', query.trim(), usage, sort]);
  const { capped, draining } = Q.useDrainPages(skills, drainSkills, Q.DEFAULT_MAX_DRAIN_PAGES, drainKey);

  if (scope === 'market' || (!allow('skills.read') && allow('market.read')))
    return <MarketSkillsPage skills={skills} install={install} canInstall={allow('market.install')} />;

  const chips = [
    ...CC.mkChip('q', '关键词', query.trim(), () => patch({ q: undefined }, true)),
    ...CC.mkChip('status', '状态', skillStatus && STATUS_META[skillStatus][0], () => patch({ status: undefined })),
    ...CC.mkChip('usage', '使用情况', usage !== 'all' && (usage === 'bound' ? '已绑定' : '未绑定'), () =>
      patch({ usage: undefined }),
    ),
  ];
  const canCreate = allow('skills.create');
  const canMarket = allow('market.read');
  const busyImp = importSkill.isPending;
  const marketBtn = (
    <Button variant="outline" onClick={openMarket}>
      浏览技能市场
    </Button>
  );
  const createBtn = canCreate ? (
    <Button
      ref={createBtnRef}
      onClick={(e) => {
        focus.capture(e.currentTarget);
        setDialog('create');
      }}
    >
      <I.Plus data-icon="inline-start" aria-hidden="true" /> 新建技能
    </Button>
  ) : undefined;
  const pendingDrain = skills.status === 'success' && draining && !visible.length;
  const moreTrig = (
    <Button variant="ghost" size="icon" aria-label="更多操作" disabled={busyImp} aria-busy={busyImp}>
      <I.EllipsisVertical aria-hidden="true" />
    </Button>
  );

  return (
    <CC.CrudCollection
      section="skills"
      search={query}
      onSearchChange={(q) => patch({ q: q || undefined }, true)}
      sort={sort}
      onSortChange={(n) => patch({ sort: n === 'newest' ? undefined : n })}
      count={visible.length}
      countPartial={skills.hasNextPage}
      status={pendingDrain ? 'pending' : skills.status}
      error={skills.error}
      onRetry={() => void skills.refetch()}
      rows={visible}
      rowKey={(s) => s.id}
      rowLabel={(s) => s.name}
      columns={[
        ...BASE_COLS,
        CC.col<SkillRow>(
          'actions',
          '操作',
          (s) => <CC.RowActionTrigger menu={rowMenu} row={s} label={`操作 ${s.name}`} onTrigger={focus.capture} />,
          { width: '56px', locked: true, align: 'end' },
        ),
      ]}
      tableLabel="技能列表"
      onRowClick={(s, el) => {
        focus.capture(el);
        setDialog(s);
      }}
      card={{
        title: (s) => (
          <span className="block truncate" title={s.name}>
            {s.name}
          </span>
        ),
        subtitle: (s) => s.description || undefined,
        badge: statusCell,
        rows: (s) => [
          ...(s.status === 'rejected' && s.reviewNote
            ? [
                {
                  label: '驳回原因',
                  value: (
                    <span className="line-clamp-2 text-danger" title={s.reviewNote}>
                      {s.reviewNote}
                    </span>
                  ),
                },
              ]
            : []),
          { label: '专家', value: agentCell(s), mono: true },
          { label: '来源', value: srcCell(s) },
        ],
      }}
      view={view}
      onViewChange={visible.length ? (v) => patch({ view: v === 'cards' ? undefined : v }) : undefined}
      leadingFilters={<SegmentedToggle label="技能来源" value="internal" options={SCOPE_OPTS} onChange={openMarket} />}
      menuFilters={
        <>
          <FilterSelect
            value={skillStatus ?? 'all'}
            onValueChange={(v) => patch({ status: v === 'all' ? undefined : (v as Skill['status']) })}
            options={STATUS_OPTS}
            label="按审核状态筛选"
            className="w-full"
          />
          <FilterSelect
            value={usage}
            onValueChange={(v) => patch({ usage: v === 'all' ? undefined : (v as 'bound' | 'unbound') })}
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
            onValueChange={(fs, d) => {
              d.cancel();
              if (fs[0]) void importMd(fs[0]);
            }}
          />
          {createBtn}
          {allow('skills.import') && (
            <DM.DropdownMenu>
              <DM.DropdownMenuTrigger render={moreTrig} />
              <DM.DropdownMenuContent align="end" sideOffset={4} className="w-44">
                <DM.DropdownMenuGroup>
                  <DM.DropdownMenuItem disabled={busyImp} aria-busy={busyImp} onSelect={() => importCtrl.open()}>
                    <I.Upload aria-hidden="true" />
                    {busyImp ? '导入中…' : '导入 SKILL.md'}
                  </DM.DropdownMenuItem>
                </DM.DropdownMenuGroup>
              </DM.DropdownMenuContent>
            </DM.DropdownMenu>
          )}
        </>
      }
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
        action: (
          <Button variant="outline" size="sm" onClick={clearFilters}>
            清除全部筛选
          </Button>
        ),
      }}
      cursorFooter={{ query: skills, autoDrain: drainSkills && !capped, className: 'pt-2' }}
      confirm={
        deleting && {
          open: true,
          title: '删除技能',
          confirmLabel: '删除',
          triggerRef: focus.ref,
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
          {dialog && (
            <SkillDialog
              {...defined({ skill: dialog === 'create' ? undefined : dialog })}
              readOnly={dialog !== 'create' && !allow('skills.update')}
              canReadFiles={allow('skills.files.read')}
              canWriteFiles={allow('skills.files.write')}
              finalFocus={focus.finalFocus}
              onClose={() => setDialog(null)}
            />
          )}
          {rejecting && (
            <FormDialog
              onClose={() => setRejecting(null)}
              finalFocus={focus.finalFocus}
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
          <CC.RowActionsMenu
            menu={rowMenu}
            items={(s) => [
              allow('skills.update') && rowAction('编辑', I.Pencil, { onSelect: () => setDialog(s) }),
              allow('skills.files.read') &&
                s.status === 'published' &&
                rowAction('导出 SKILL.md', I.Download, { href: `/api/skills/${s.id}/file` }),
              allow('skills.update') &&
                (s.status === 'draft' || s.status === 'rejected') &&
                rowAction('提交审核', I.Send, {
                  disabled: submitSkill.isPending,
                  onSelect: () => runAction(submitSkill, s.id, (n) => `已提交「${n}」审核`),
                }),
              allow('skills.review') &&
                s.status === 'pending' &&
                rowAction('批准', I.Check, {
                  disabled: approveSkill.isPending,
                  onSelect: () => runAction(approveSkill, s.id, (n) => `已发布「${n}」`),
                }),
              allow('skills.review') &&
                s.status === 'pending' &&
                rowAction('驳回', I.X, { danger: true, onSelect: () => setRejecting(s) }),
              allow('skills.delete') && rowAction('删除', I.Trash2, { danger: true, onSelect: () => setDeleting(s) }),
            ]}
          />
        </>
      }
    />
  );
}
