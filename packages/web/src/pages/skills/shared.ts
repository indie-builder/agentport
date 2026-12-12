import * as I from 'lucide-react';
import { z } from 'zod';

import * as CC from '../../components/crud-collection.js';
import type { RowActionItem } from '../../components/row-actions-menu.js';
import type { Skill, SkillInput, SkillWithAgentCount } from '../../lib/api.js';

export type SkillRow = SkillWithAgentCount;

export const EMPTY_SKILL: SkillInput = { slug: '', name: '', description: '', body: '' };
export const EMPTY_FILE = { path: '', content: '' };
export const USAGE_OPTS = CC.toOpts({ all: '全部技能', bound: '已绑定', unbound: '未绑定' });
export const SCOPE_OPTS = CC.toOpts({ internal: '内部', market: '市场' });
export const MARKET_VIEWS = CC.toOpts({ 'all-time': '总榜', trending: '趋势', hot: '新热' });

export const STATUS_META: Record<Skill['status'], [string, 'outline' | 'warn' | 'success' | 'danger']> = {
  draft: ['草稿', 'outline'],
  pending: ['待审', 'warn'],
  published: ['已发布', 'success'],
  rejected: ['已驳回', 'danger'],
};

export const STATUS_OPTS = CC.toOpts(
  { draft: '草稿', pending: '待审', published: '已发布', rejected: '已驳回' },
  '全部状态',
);

export const rejectSchema = z.object({ note: z.string().trim().min(1, '请填写驳回原因').max(500) });

export const rowAction = (label: string, icon: I.LucideIcon, extra: Partial<RowActionItem>): RowActionItem => ({
  label,
  icon,
  ...extra,
});
