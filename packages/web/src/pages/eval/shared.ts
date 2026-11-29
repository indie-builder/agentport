import { type EvalDataset, evalDatasetSchema } from '@agentport/shared';
import type { EvalTarget } from '../../lib/api.js';

export type EvalTab = 'runs' | 'cases' | 'compare';
export type EvalDiffFilter = 'changed' | 'regressed' | 'all';

export type EvalSearchPatch = {
  agent?: string | undefined;
  tab?: EvalTab | undefined;
  run?: string | undefined;
  failedOnly?: string | undefined;
  caseId?: string | undefined;
  base?: string | undefined;
  head?: string | undefined;
  diff?: EvalDiffFilter | undefined;
};

export function getEvalStartDisabledReason(state: {
  hasRunning: boolean;
  agentsPending: boolean;
  agentsError: boolean;
  missingAgent: boolean;
  effectiveAgentId: string | null;
  target: EvalTarget;
  missingPublished: boolean;
  accessPending: boolean;
  accessFailed: boolean;
  canExecuteEval: boolean;
  casesPending: boolean;
  casesError: boolean;
  casesEmpty: boolean;
}): string | null {
  if (state.hasRunning) return '已有评估正在运行，请等待结束或先停止';
  if (state.agentsPending) return '专家加载中，稍后再试';
  if (state.agentsError) return '专家加载失败，请重试';
  if (state.missingAgent) return '所选专家不存在，请清除筛选或重新选择';
  if (!state.effectiveAgentId) return '先创建一个专家';
  if (state.target === 'published' && state.missingPublished)
    return '该专家尚未发布，请先发布或选择当前草稿';
  if (state.accessPending) return '正在检查评估权限，稍后再试';
  if (state.accessFailed) return '评估权限加载失败，请重试';
  if (!state.canExecuteEval) return '当前账户没有执行该专家评估的权限';
  if (state.casesPending) return '用例加载中，稍后再试';
  if (state.casesError) return '用例加载失败，请重试';
  if (state.casesEmpty) return '先新建至少一个用例';
  return null;
}

export async function parseEvalDatasetFile(file: File): Promise<EvalDataset> {
  if (file.size > 1_048_576) {
    throw new Error('评估用例文件不能超过 1 MiB，请拆分后重试。');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(await file.text());
  } catch {
    throw new Error('文件不是有效的 JSON，请选择由「导出 JSON」生成的用例文件。');
  }
  const parsed = evalDatasetSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const at = first?.path.join('.');
    throw new Error(
      `文件格式不符合评估用例数据集${at ? `（${at}）` : ''}：${first?.message ?? '校验失败'}`,
    );
  }
  return parsed.data;
}
