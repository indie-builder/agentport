import { AGENT_ROLES, type AgentSummary } from '@agentport/shared';
import * as L from 'lucide-react';

import { toOpts } from '../../components/filter-select.js';

export const LIFECYCLE_OPTS = toOpts({ active: '进行中', archived: '已归档', deleted: '已删除' });
export const STATUS_OPTS = toOpts({ enabled: '已启用', all: '全部', disabled: '已停用' });
export const SORT_OPTS = toOpts({ newest: '最新创建', recent: '最近使用', name: '名称排序' });
export const ROLE_OPTS = [{ value: '', label: '全部角色' }, ...AGENT_ROLES.map((r) => ({ value: r, label: r }))];

export const EMPTY_META = {
  active: [
    'permission',
    'page',
    '还没有可用的专家',
    '刷新权限',
    undefined,
    '管理员为你分配专家或开启创建权限后，会显示在这里。',
  ],
  archived: ['clear', 'section', '没有已归档的专家', '返回使用中的专家', L.Archive, undefined],
  deleted: ['clear', 'section', '回收站为空', '返回使用中的专家', L.Trash2, undefined],
} as const;

export const CLEAR_FILTERS = {
  q: undefined,
  role: undefined,
  tag: undefined,
  favorite: undefined,
  lifecycle: undefined,
  order: undefined,
  status: undefined,
};

export const roleOf = (a: AgentSummary) => a.role?.trim() || '通用助手';
export const isLifecycle = (n: string): n is 'active' | 'archived' | 'deleted' =>
  n === 'active' || n === 'archived' || n === 'deleted';
export const isStatus = (n: string): n is 'all' | 'enabled' | 'disabled' =>
  n === 'all' || n === 'enabled' || n === 'disabled';
