import type { Skill, SkillWithAgentCount } from '@agentport/shared';
import type { MenuController } from '@ui-sdk/react/menu';
import { Check, Download, EllipsisVertical, Pencil, Send, Trash2, X } from 'lucide-react';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { MappedStatusBadge, type StatusMapEntry } from '../../components/list-scaffold.js';

export const skillUsageOptions = [
  { value: 'all', label: '全部技能' },
  { value: 'bound', label: '已绑定' },
  { value: 'unbound', label: '未绑定' },
];
export const skillStatusOptions = [
  { value: 'all', label: '全部状态' },
  { value: 'draft', label: '草稿' },
  { value: 'pending', label: '待审' },
  { value: 'published', label: '已发布' },
  { value: 'rejected', label: '已驳回' },
];
export const skillScopeOptions = [
  { value: 'internal', label: '内部' },
  { value: 'market', label: '市场' },
] as const;

import { RecordRows } from '../../components/record-rows.js';
import { Button } from '../../components/ui/button.js';
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '../../components/ui/card.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import type { ListView } from '../../components/view-toggle.js';

export const SKILL_STATUS_MAP: Record<Skill['status'], StatusMapEntry> = {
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

export function SkillListViews({
  skills,
  view,
  rowMenu,
  onInspect,
  onTrigger,
}: {
  skills: readonly SkillWithAgentCount[];
  view: ListView;
  rowMenu: MenuController<SkillWithAgentCount>;
  onInspect: (skill: Skill, el: HTMLElement) => void;
  onTrigger: (el: HTMLElement) => void;
}) {
  if (view !== 'cards') {
    return (
      <ul className="divide-y divide-line border-y">
        {skills.map((skill) => (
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
                onClick={(e) => onInspect(skill, e.currentTarget)}
              >
                <span className="truncate text-base" title={skill.name}>
                  {skill.name}
                </span>
              </Button>
              <p className="truncate text-sm text-muted-foreground">{skill.description}</p>
              {skill.status === 'rejected' && skill.reviewNote ? (
                <p
                  className="truncate text-sm text-danger"
                  title={skill.reviewNote}
                >{`驳回原因：${skill.reviewNote}`}</p>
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
            <SkillMenuTrigger skill={skill} menu={rowMenu} onTrigger={onTrigger} />
          </li>
        ))}
      </ul>
    );
  }

  return (
    <ul
      aria-label="技能列表"
      className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,288px),1fr))] gap-4 pt-2"
    >
      {skills.map((skill) => (
        <li key={skill.id} className="min-w-0">
          <Card size="sm" className="h-full">
            <CardHeader>
              <CardTitle className="min-w-0">
                <Button
                  variant="ghost"
                  size="none"
                  aria-label={`查看技能 ${skill.name}`}
                  className="w-full min-w-0 justify-start text-left"
                  onClick={(e) => onInspect(skill, e.currentTarget)}
                >
                  <span className="block min-w-0 truncate" title={skill.name}>
                    {skill.name}
                  </span>
                </Button>
              </CardTitle>
              <CardAction className="flex items-center gap-1">
                <MappedStatusBadge value={skill.status} map={SKILL_STATUS_MAP} />
                <SkillMenuTrigger skill={skill} menu={rowMenu} onTrigger={onTrigger} />
              </CardAction>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <p className="line-clamp-2 break-words text-sm text-muted-foreground">
                {skill.description}
              </p>
              {skill.status === 'rejected' && skill.reviewNote ? (
                <p
                  className="line-clamp-2 break-words text-sm text-danger"
                  title={skill.reviewNote}
                >{`驳回原因：${skill.reviewNote}`}</p>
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
            </CardContent>
          </Card>
        </li>
      ))}
    </ul>
  );
}

export function SkillRowDropdown({
  controller,
  canUpdate,
  canReadFiles,
  canReview,
  canDelete,
  submitPending,
  approvePending,
  onEdit,
  onSubmit,
  onApprove,
  onReject,
  onDelete,
}: {
  controller: MenuController<SkillWithAgentCount>;
  canUpdate: boolean;
  canReadFiles: boolean;
  canReview: boolean;
  canDelete: boolean;
  submitPending: boolean;
  approvePending: boolean;
  onEdit: (skill: Skill) => void;
  onSubmit: (skill: SkillWithAgentCount) => void;
  onApprove: (skill: SkillWithAgentCount) => void;
  onReject: (skill: SkillWithAgentCount) => void;
  onDelete: (skill: SkillWithAgentCount) => void;
}) {
  return (
    <DropdownMenu controller={controller}>
      <DropdownMenuContent align="end" sideOffset={4} className="w-44">
        {(state) => {
          const skill = state.payload as SkillWithAgentCount | undefined;
          if (!skill) return null;
          return (
            <DropdownMenuGroup>
              {canUpdate ? (
                <DropdownMenuItem onSelect={() => onEdit(skill)}>
                  <Pencil /> 编辑
                </DropdownMenuItem>
              ) : null}
              {canReadFiles && skill.status === 'published' ? (
                <DropdownMenuItem render={<a href={`/api/skills/${skill.id}/file`} />}>
                  <Download /> 导出 SKILL.md
                </DropdownMenuItem>
              ) : null}
              {canUpdate && (skill.status === 'draft' || skill.status === 'rejected') ? (
                <DropdownMenuItem disabled={submitPending} onSelect={() => onSubmit(skill)}>
                  <Send /> 提交审核
                </DropdownMenuItem>
              ) : null}
              {canReview && skill.status === 'pending' ? (
                <>
                  <DropdownMenuItem disabled={approvePending} onSelect={() => onApprove(skill)}>
                    <Check /> 批准
                  </DropdownMenuItem>
                  <DropdownMenuItem variant="destructive" onSelect={() => onReject(skill)}>
                    <X /> 驳回
                  </DropdownMenuItem>
                </>
              ) : null}
              {canDelete ? (
                <DropdownMenuItem variant="destructive" onSelect={() => onDelete(skill)}>
                  <Trash2 /> 删除
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuGroup>
          );
        }}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function DeleteSkillConfirm({
  skill,
  finalFocus,
  onClose,
  onConfirm,
}: {
  skill: SkillWithAgentCount | null;
  finalFocus: () => HTMLElement | null;
  onClose: () => void;
  onConfirm: (id: string) => Promise<void>;
}) {
  if (!skill) return null;
  return (
    <ConfirmDialog
      open
      title="删除技能"
      description={
        skill.agentCount > 0
          ? `将删除「${skill.name}」。${skill.agentCount} 个智能体将失去该技能，需要重新绑定。`
          : `将删除「${skill.name}」。此操作不可撤销。`
      }
      confirmLabel="删除"
      finalFocus={finalFocus}
      onClose={onClose}
      onConfirm={() => onConfirm(skill.id)}
    />
  );
}
