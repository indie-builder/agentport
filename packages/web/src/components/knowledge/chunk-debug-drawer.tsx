import type { KnowledgeChunkStrategy } from '@agentport/shared';
import { Layers, Play, Scissors, Sparkles } from 'lucide-react';
import { useState } from 'react';

import { cn } from '../../lib/cn.js';
import { usePreviewKnowledgeChunks } from '../../lib/queries.js';
import { InspectorSheet } from '../inspector-sheet.js';
import { EmptyState, ErrorState, LoadingState } from '../states.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { Field, FieldLabel } from '../ui/field.js';
import { Textarea } from '../ui/textarea.js';

export const CHUNK_STRATEGY_LABELS: Record<KnowledgeChunkStrategy, string> = {
  auto: '自动选择',
  heading: '标题层级',
  heuristic: '段落启发式',
  recursive: '递归分隔符',
};

export const DEFAULT_SEPARATORS = ['\n\n', '\n', '。', '；', '. '];

export const formatSeparatorToken = (sep: string) =>
  sep.replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('\t', '\\t').replaceAll('\r', '\\r');

export const parseSeparatorToken = (raw: string) =>
  raw.replaceAll('\\n', '\n').replaceAll('\\t', '\t').replaceAll('\\r', '\r').replaceAll('\\\\', '\\');

export type ChunkDebugParams = {
  chunkStrategy: KnowledgeChunkStrategy;
  chunkTokens: number;
  chunkOverlap: number;
  chunkSeparators?: string[] | undefined;
  parentChildEnabled: boolean;
  parentChunkTokens: number;
};

const SAMPLES = [
  {
    id: 'markdown',
    label: 'Markdown 技术文档',
    content: `# 向量检索与混合排序架构

本文介绍知识库摄取管线与在线混合检索的核心设计，涵盖文档解析、语义分块、双路召回与重排融合。

## 1. 文档摄取与分块策略

文件上传后首先进入解析队列，提取结构化 Markdown、表格与图片描述。系统依据文档结构选择标题层级分块、段落启发式分块或递归分隔符分块。

### 1.1 父子分块（Parent-Child）

启用父子分块后，系统会保留较小的叶子分块用于高精度语义匹配，同时将相邻叶子块聚合为较大的父块上下文。在检索命中叶子块时，系统向大模型返回父块全文，显著降低断章取义风险。

## 2. 混合召回与 RRF 融合

在线检索同时触发全文检索（BM25 / pg_trgm）与向量近邻检索，随后使用 Reciprocal Rank Fusion（RRF）融合两路候选结果。若配置了重排模型，则对 Top N 候选执行语义精排。

### 2.1 降级兜底机制

当外部 Embedding 或 Rerank 端点超时或限流时，检索自动回退到关键词召回，并在响应中携带 \`degraded: true\` 与诊断信息，保证核心问答链路不中断。`,
  },
  {
    id: 'policy',
    label: '制度条款',
    content: `员工差旅与费用报销管理办法（2026 修订版）

第一条 总则
为规范公司员工因公出差审批、交通住宿标准及费用报销流程，提高资金使用效率，结合公司实际经营情况制定本办法。本办法适用于公司全体正式员工及经批准参与出差项目的实习与外派人员。

第二条 出差审批与行程变更
2.1 员工因公出差须至少提前 2 个工作日在审批系统提交出差申请，写明出差事由、起止日期、目的地及预算明细。
2.2 部门负责人审批通过后方可预订机票或火车票；跨省紧急出差经口头同意后，须于出发后 24 小时内补录申请。
2.3 因业务需要变更行程或延长出差时间的，须在变更发生前提交补充说明，否则超支部分不予报销。

第三条 交通与住宿标准
3.1 航空出行原则上预订经济舱，优先选择提前 3 天以上折扣票；单程航程超过 6 小时的国际航线经副总裁批准可升级超级经济舱。
3.2 铁路出行标准为高铁二等座或普通列车软卧；市内交通优先使用合规网约车企业账号，实报实销。
3.3 住宿标准按城市级别划分：一线城市每晚不超过 650 元，新一线及省会城市不超过 500 元，其他城市不超过 380 元。

第四条 报销时限与票据要求
出差结束后 15 个自然日内须提交报销单并附合规电子发票、行程单及审批记录；超过 30 个自然日未提报且无正当理由的，财务部有权退回处理。`,
  },
  {
    id: 'table',
    label: '表格混排',
    content: `# 生产发布值班手册

上线前需要完成变更审批、回滚预案确认与核心指标基线核对，确认无误后再通知值班同学执行发布。

## 上线检查清单

- 确认变更单已由模块负责人与 SRE 双人审批通过
- 回滚镜像版本与数据库兼容方案已同步至发布群
- 核心错误率、P99 延迟与队列堆积监控看板已打开

## 值班角色与时间安排

| 角色 | 核心职责 | 介入时间 | 联系方式 |
| --- | --- | --- | --- |
| 发布负责人 | 执行灰度切流、全量发布与一键回滚 | 20:00 | 值班主频道 |
| 指标观察员 | 持续监控错误率、延迟与慢查询波动 | 20:10 | 监控告警群 |
| 应急记录员 | 记录发布节点、异常现象与复盘素材 | 全程 | 事故工单系统 |

## 发布后观察标准

| 监控项 | 正常基线 | 告警阈值 | 处置动作 |
| --- | --- | --- | --- |
| API 5xx 错误率 | < 0.05% | ≥ 0.30% | 立即暂停灰度并回滚 |
| 检索 P95 延迟 | < 320ms | ≥ 900ms | 检查向量连接池与重排耗时 |
| 后台队列堆积 | < 20 | ≥ 200 | 排查 Worker 并发与外部限流 |

发布完成后观察 30 分钟，所有核心指标回到基线视为发布成功；出现异常时按回滚预案执行，并在处理记录中补齐根因与改进项。`,
  },
] as const;

export function ChunkDebugDrawer({
  open,
  onOpenChange,
  baseId,
  params,
  finalFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  baseId: string;
  params: ChunkDebugParams;
  finalFocus?: (() => HTMLElement | null) | undefined;
}) {
  const [presetId, setPresetId] = useState<string>(SAMPLES[0].id);
  const [sample, setSample] = useState<string>(SAMPLES[0].content);
  const preview = usePreviewKnowledgeChunks(baseId);

  const runPreview = () => {
    const trimmed = sample.trim();
    if (!trimmed) return;
    preview.mutate({
      sample: trimmed,
      chunkTokens: params.chunkTokens,
      chunkOverlap: params.chunkOverlap,
      chunkStrategy: params.chunkStrategy,
      ...(params.chunkStrategy === 'recursive' && params.chunkSeparators?.length
        ? { chunkSeparators: params.chunkSeparators }
        : {}),
      parentChildEnabled: params.parentChildEnabled,
      ...(params.parentChildEnabled ? { parentChunkTokens: params.parentChunkTokens } : {}),
    });
  };

  const d = preview.data;

  return (
    <InspectorSheet
      open={open}
      onOpenChange={onOpenChange}
      title="分块调试器"
      description="使用当前未保存的分块参数实时预览切分效果、Token 分布与父子块归属。"
      size="lg"
      className="data-[side=right]:sm:max-w-[760px]"
      finalFocus={finalFocus}
      actions={
        <Button
          type="button"
          size="sm"
          disabled={!sample.trim() || preview.isPending}
          aria-busy={preview.isPending}
          onClick={runPreview}
        >
          <Play data-icon="inline-start" aria-hidden="true" />
          {preview.isPending ? '计算中…' : '运行预览'}
        </Button>
      }
    >
      <div className="flex min-w-0 flex-col gap-4">
        <div className="flex flex-wrap items-center gap-2 rounded-item border border-line bg-sunken/70 px-3 py-2 text-xs text-muted-foreground">
          <Scissors className="size-3.5 shrink-0 text-fg" aria-hidden="true" />
          <span>
            策略 <strong className="font-medium text-fg">{CHUNK_STRATEGY_LABELS[params.chunkStrategy]}</strong>
          </span>
          <span>·</span>
          <span className="tabular-nums">
            分块 <strong className="font-medium text-fg">{params.chunkTokens}</strong> / 重叠{' '}
            <strong className="font-medium text-fg">{params.chunkOverlap}</strong>
          </span>
          {params.parentChildEnabled && (
            <>
              <span>·</span>
              <span className="tabular-nums">
                父子分块 <strong className="font-medium text-fg">父块 {params.parentChunkTokens}</strong>
              </span>
            </>
          )}
          {params.chunkStrategy === 'recursive' && params.chunkSeparators && params.chunkSeparators.length > 0 && (
            <>
              <span>·</span>
              <span className="font-mono text-2xs text-fg">
                分隔符: {params.chunkSeparators.map(formatSeparatorToken).join(' , ')}
              </span>
            </>
          )}
        </div>

        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-fg">示例文档</span>
            <div className="flex flex-wrap items-center gap-1.5">
              {SAMPLES.map((item) => (
                <Button
                  key={item.id}
                  type="button"
                  size="xs"
                  variant={presetId === item.id ? 'secondary' : 'outline'}
                  disabled={preview.isPending}
                  onClick={() => {
                    setPresetId(item.id);
                    setSample(item.content);
                  }}
                >
                  {item.label}
                </Button>
              ))}
            </div>
          </div>
          <Field className="gap-1">
            <FieldLabel htmlFor="chunk-debug-sample" className="sr-only">
              调试样本文本
            </FieldLabel>
            <Textarea
              id="chunk-debug-sample"
              value={sample}
              rows={7}
              maxLength={20000}
              disabled={preview.isPending}
              placeholder="粘贴任意文档片段进行分块调试…"
              onChange={(e) => {
                setPresetId('custom');
                setSample(e.target.value);
              }}
            />
            <span className="text-right text-2xs tabular-nums text-muted-foreground">{sample.length} / 20000 字符</span>
          </Field>
        </div>

        <div className="flex min-w-0 flex-col gap-3 border-t border-line pt-4">
          {preview.isPending ? (
            <LoadingState rows={4} />
          ) : preview.isError ? (
            <ErrorState error={preview.error} title="分块预览没有生成" onRetry={runPreview} />
          ) : !d ? (
            <EmptyState
              variant="idle"
              scale="section"
              icon={<Sparkles aria-hidden="true" />}
              title="点击「运行预览」查看分块结果"
              description="支持选择上方预设样例或直接粘贴真实业务文档。"
              action={
                <Button type="button" variant="outline" size="sm" disabled={!sample.trim()} onClick={runPreview}>
                  <Play data-icon="inline-start" aria-hidden="true" /> 运行预览
                </Button>
              }
            />
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <StatusBadge tone="brand">实际策略：{CHUNK_STRATEGY_LABELS[d.strategyUsed]}</StatusBadge>
                <StatusBadge>分块数 {d.totalChunks || d.stats.count}</StatusBadge>
                {(d.parentCount > 0 || params.parentChildEnabled) && (
                  <StatusBadge tone="outline">
                    <Layers className="mr-1 inline size-3" aria-hidden="true" />
                    父块数 {d.parentCount}
                  </StatusBadge>
                )}
                <StatusBadge tone="outline">均值 {d.avgTokens} Token</StatusBadge>
                <StatusBadge tone="outline">
                  范围 {d.minTokens}–{d.maxTokens} Token
                </StatusBadge>
                <span className="ml-auto text-xs tabular-nums text-muted-foreground">
                  均值 {d.stats.avgChars} 字符（{d.stats.minChars}–{d.stats.maxChars}）
                </span>
              </div>

              <ul className="flex flex-col gap-2.5">
                {d.chunks.map((c) => (
                  <li
                    key={c.index}
                    className={cn(
                      'flex flex-col gap-2 rounded-item border border-line bg-surface p-3',
                      c.indexRole === 'parent' && 'bg-sunken/60',
                    )}
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="rounded-tag bg-selected px-1.5 py-0.5 font-mono text-2xs font-medium tabular-nums text-fg">
                        #{c.index + 1}
                      </span>
                      {c.heading && (
                        <span
                          className="max-w-[320px] truncate rounded-tag bg-chip px-1.5 py-0.5 text-2xs text-fg"
                          title={c.heading}
                        >
                          {c.heading}
                        </span>
                      )}
                      {c.parentOrdinal != null && <StatusBadge tone="outline">父块 #{c.parentOrdinal + 1}</StatusBadge>}
                      <span className="ml-auto shrink-0 font-mono text-2xs tabular-nums text-muted-foreground">
                        {c.estimatedTokens != null ? `${c.estimatedTokens} tok · ` : ''}
                        {c.length} 字符
                      </span>
                    </div>
                    <p className="whitespace-pre-wrap break-words text-xs leading-5 text-fg">{c.content}</p>
                  </li>
                ))}
              </ul>
              {d.truncated && <p className="text-xs text-muted-foreground">仅显示前 50 块</p>}
            </>
          )}
        </div>
      </div>
    </InspectorSheet>
  );
}
