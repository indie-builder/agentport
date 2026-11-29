import type { MemoryHealth } from '@agentport/shared';
import type { StatusMapEntry } from '../list-scaffold.js';

export const HEALTH_TONE: Record<MemoryHealth['level'], 'success' | 'warn' | 'danger'> = {
  ok: 'success',
  warn: 'warn',
  danger: 'danger',
};

export const HEALTH_LABEL: Record<MemoryHealth['level'], string> = {
  ok: '正常',
  warn: '注意',
  danger: '异常',
};

export const HEALTH_STATUS_MAP: Record<MemoryHealth['level'], StatusMapEntry> = {
  ok: { label: '正常', tone: 'success' },
  warn: { label: '注意', tone: 'warn' },
  danger: { label: '异常', tone: 'danger' },
};
