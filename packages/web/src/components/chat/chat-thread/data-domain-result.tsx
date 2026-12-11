import { Link } from '@tanstack/react-router';
import { ChartColumn, ChevronRight, CircleAlert, Download, Table2 } from 'lucide-react';
import { useId, useState } from 'react';
import * as RC from 'recharts';

import { downloadBlob } from '../../../lib/browser-files.js';
import * as DD from '../../../lib/data-domain-result.js';
import { CodeBlock, JsonBlock } from '../../code-block.js';
import { type DataColumn, DataTable } from '../../data-table.js';
import { StatusBadge } from '../../status-badge.js';
import { Button, buttonVariants } from '../../ui/button.js';
import { type ChartConfig, ChartContainer, ChartTooltip, ChartTooltipContent } from '../../ui/chart.js';
import * as Col from '../../ui/collapsible.js';
import { Field, FieldLabel } from '../../ui/field.js';
import * as S from '../../ui/select.js';
import * as Tabs from '../../ui/tabs.js';

const MAX_ROWS = 200;
const MARGIN = { top: 8, right: 8, bottom: 0, left: 8 };
const AXIS = { tickLine: false, axisLine: false, tickMargin: 8 } as const;
const AGG: Record<DD.ChartAggregation, string> = {
  none: '不聚合',
  sum: '求和',
  avg: '平均',
  count: '计数',
  min: '最小',
  max: '最大',
};
const TYPE: Record<DD.ChartType, string> = { bar: '柱状图', line: '折线图', scatter: '散点图' };
const AGG_ITEMS = (Object.keys(AGG) as DD.ChartAggregation[]).map((v) => ({
  value: v,
  label: AGG[v],
}));
const TYPE_ITEMS = (Object.keys(TYPE) as DD.ChartType[]).map((v) => ({
  value: v,
  label: TYPE[v],
}));

type SelectSpec = {
  key: string;
  label: string;
  aria: string;
  cls: string;
  value: string;
  items: { value: string; label: string }[];
  onChange: (v: string) => void;
  disabled?: boolean;
  display?: string | undefined;
};

export function DataDomainResultView({ result }: { result: DD.DataDomainQueryResult }) {
  const [view, setView] = useState<'table' | 'chart'>('table');
  const isEmpty = result.rows.length === 0;
  const rowsAll = isEmpty ? [] : result.rows;
  const plan = DD.chartPlan(result.columns, rowsAll);
  const dimCols = [...plan.dimensions, ...plan.measures];
  const defaultDim = dimCols[0];
  const defaultMeasure = plan.measures.find((c) => c.index !== defaultDim?.index) ?? plan.measures[0];
  const [dimension, setDimension] = useState(String(defaultDim?.index ?? ''));
  const [measure, setMeasure] = useState(String(defaultMeasure?.index ?? ''));
  const [aggregation, setAggregation] = useState<DD.ChartAggregation>('none');
  const [chartTypeChoice, setChartTypeChoice] = useState<DD.ChartType | null>(null);
  const fieldId = useId();

  const sliced = rowsAll.length > MAX_ROWS;
  const dimCol = dimCols.find((c) => String(c.index) === dimension) ?? defaultDim;
  const measureCol = plan.measures.find((c) => String(c.index) === measure) ?? defaultMeasure;
  const types = DD.inferColumnTypes(result.columns, rowsAll);
  const columns: DataColumn<{ key: string; cells: unknown[] }>[] = result.columns.map((name, i) => ({
    id: `c${i}`,
    header: name,
    numeric: types[i] === 'number',
    cell: (row) => DD.formatCell(row.cells[i]),
  }));
  const rows = rowsAll.slice(0, MAX_ROWS).map((cells, i) => ({ key: String(i), cells }));

  const hasColumns = dimCol !== undefined && measureCol !== undefined;
  const chartable = hasColumns && dimCol.index !== measureCol.index;
  const scatterValid = chartable && types[dimCol.index] === 'number' && types[measureCol.index] === 'number';
  const selectedType =
    chartTypeChoice ?? DD.suggestChartType(result.columns, rowsAll, dimCol?.index ?? -1, measureCol?.index ?? -1);
  const scatterFallback = selectedType === 'scatter' && !scatterValid;
  const effectiveType = scatterFallback ? 'bar' : selectedType;
  const isScatter = effectiveType === 'scatter';
  const chartPoints = chartable ? DD.aggregateChartData(rowsAll, dimCol.index, measureCol.index, aggregation) : [];
  const seriesData = chartPoints.slice(0, MAX_ROWS).map((pt, i) => ({ position: i, ...pt }));
  const scatterPoints = scatterValid && isScatter ? DD.scatterChartData(rowsAll, dimCol.index, measureCol.index) : [];
  const scatterData = scatterPoints.slice(0, MAX_ROWS);
  const plottedCount = isScatter ? scatterPoints.length : chartPoints.length;
  const dimName = dimCol?.name ?? '';
  const measureName = measureCol?.name ?? '';
  const chartConfig = {
    value: { label: measureName || '值', color: 'var(--color-chart-runs)' },
    x: { label: dimName || 'X', color: 'var(--color-chart-runs)' },
    y: { label: measureName || 'Y', color: 'var(--color-chart-runs)' },
  } satisfies ChartConfig;
  const truncNote = plottedCount > MAX_ROWS ? `，仅显示前 ${MAX_ROWS} 个点，共 ${plottedCount} 个` : '';
  const caption = isScatter
    ? `散点图，维度 ${dimName}，度量 ${measureName}，散点不聚合${truncNote}`
    : `${TYPE[effectiveType]}，维度 ${dimName}，度量 ${measureName}，聚合方式 ${AGG[aggregation]}${truncNote}`;
  const tableHeaders = isScatter
    ? [`${dimName}(X)`, `${measureName}(Y)`]
    : [dimName, `${AGG[aggregation]}(${measureName})`];
  const tableRows = isScatter
    ? scatterData.map((pt, i) => ({
        key: String(i),
        label: DD.formatCell(pt.x),
        value: DD.formatCell(pt.y),
      }))
    : seriesData.map((pt, i) => ({
        key: String(i),
        label: pt.label,
        value: DD.formatCell(pt.value),
      }));
  const chartRendered = isScatter ? scatterPoints.length > 0 : chartable && seriesData.length > 0;
  const hint = isScatter
    ? `X：${dimName}，Y：${measureName}。`
    : !chartable
      ? '维度和度量不能是同一列。'
      : aggregation === 'none'
        ? '不聚合：每行一个数据点。'
        : aggregation === 'count'
          ? `按 ${dimName} 计数（每个分组的有效数值个数）。`
          : `按 ${dimName} ${AGG[aggregation]}。`;

  const selects: SelectSpec[] = [
    {
      key: 'dimension',
      label: '维度',
      aria: '图表维度',
      cls: 'w-44',
      value: String(dimCol?.index ?? ''),
      items: dimCols.map((c) => ({ value: String(c.index), label: c.name })),
      onChange: setDimension,
    },
    {
      key: 'measure',
      label: '度量',
      aria: '图表度量',
      cls: 'w-44',
      value: String(measureCol?.index ?? ''),
      items: plan.measures.map((c) => ({ value: String(c.index), label: c.name })),
      onChange: setMeasure,
    },
    {
      key: 'aggregation',
      label: '聚合方式',
      aria: '图表聚合方式',
      cls: 'w-36',
      value: aggregation,
      items: AGG_ITEMS,
      onChange: (v) => setAggregation(v as DD.ChartAggregation),
      disabled: isScatter,
      display: isScatter ? '散点不聚合' : undefined,
    },
    {
      key: 'type',
      label: '图表类型',
      aria: '图表类型',
      cls: 'w-32',
      value: effectiveType,
      items: TYPE_ITEMS,
      onChange: (v) => setChartTypeChoice(v as DD.ChartType),
    },
  ];
  const SeriesChart = effectiveType === 'line' ? RC.LineChart : RC.BarChart;

  return (
    <div className="flex min-w-0 flex-col gap-2">
      {(sliced || result.truncated) && (
        <p className="text-xs text-muted-foreground">
          {sliced &&
            (view === 'table'
              ? `显示前 ${MAX_ROWS} 行，共 ${result.rowCount} 行`
              : `表格显示前 ${MAX_ROWS} 行，图表基于全部 ${result.rowCount} 行`)}
          {sliced && result.truncated && ' · '}
          {result.truncated && '结果已达查询上限，已截断'}
        </p>
      )}
      <Tabs.Tabs value={view} onValueChange={setView} className="min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Tabs.TabsList aria-label="结果视图">
            <Tabs.TabsTrigger value="table">
              <Table2 aria-hidden="true" />
              表格
            </Tabs.TabsTrigger>
            <Tabs.TabsTrigger value="chart">
              <ChartColumn aria-hidden="true" />
              图表
            </Tabs.TabsTrigger>
          </Tabs.TabsList>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={result.columns.length === 0}
            onClick={() =>
              downloadBlob(
                new Blob([DD.formatDataDomainCsv(result.columns, result.rows)], { type: 'text/csv;charset=utf-8' }),
                'query-result.csv',
              )
            }
          >
            <Download data-icon="inline-start" aria-hidden="true" />
            导出 CSV
          </Button>
        </div>
        <Tabs.TabsContent value="table">
          <DataTable
            rows={rows}
            columns={columns}
            rowKey={(r) => r.key}
            label="查询结果"
            empty="查询无结果"
            hideRowCount={sliced}
          />
        </Tabs.TabsContent>
        <Tabs.TabsContent value="chart">
          {isEmpty ? (
            <p className="text-xs text-muted-foreground">查询无结果</p>
          ) : !hasColumns ? (
            <p className="text-xs text-muted-foreground">没有可用于图表的维度与度量。</p>
          ) : (
            <div className="flex min-w-0 flex-col gap-2">
              <div className="flex flex-wrap items-end gap-3">
                {selects.map((s) => (
                  <Field key={s.key} className={s.cls}>
                    <FieldLabel htmlFor={`${fieldId}-${s.key}`}>{s.label}</FieldLabel>
                    <S.Select
                      value={s.value}
                      items={s.items}
                      disabled={Boolean(s.disabled)}
                      onValueChange={(v) => v !== null && s.onChange(v)}
                    >
                      <S.SelectTrigger id={`${fieldId}-${s.key}`} aria-label={s.aria} className="w-full">
                        <S.SelectValue>{s.display}</S.SelectValue>
                      </S.SelectTrigger>
                      <S.SelectContent>
                        <S.SelectGroup>
                          {s.items.map((o) => (
                            <S.SelectItem key={o.value} value={o.value}>
                              {o.label}
                            </S.SelectItem>
                          ))}
                        </S.SelectGroup>
                      </S.SelectContent>
                    </S.Select>
                  </Field>
                ))}
              </div>
              <p className="text-xs text-muted-foreground">{hint}</p>
              {scatterFallback && <p className="text-xs text-muted-foreground">散点图需要两个不同的数值列。</p>}
              {!chartRendered ? (
                (isScatter || chartable) && <p className="text-xs text-muted-foreground">没有可绘制的数据点</p>
              ) : (
                <>
                  <div aria-hidden="true">
                    <ChartContainer config={chartConfig} className="aspect-auto h-64 w-full">
                      {isScatter ? (
                        <RC.ScatterChart accessibilityLayer={false} margin={MARGIN}>
                          <RC.CartesianGrid />
                          <RC.XAxis type="number" dataKey="x" name={dimName} {...AXIS} />
                          <RC.YAxis type="number" dataKey="y" name={measureName} width="auto" {...AXIS} />
                          <ChartTooltip
                            cursor={{ strokeDasharray: '3 3' }}
                            content={<ChartTooltipContent hideLabel />}
                          />
                          <RC.Scatter data={scatterData} fill="var(--color-value)" isAnimationActive={false} />
                        </RC.ScatterChart>
                      ) : (
                        <SeriesChart accessibilityLayer={false} data={seriesData} margin={MARGIN}>
                          <RC.CartesianGrid vertical={false} />
                          <RC.XAxis
                            dataKey="position"
                            minTickGap={24}
                            tickFormatter={(v: number) => seriesData[v]?.label ?? ''}
                            {...AXIS}
                          />
                          <RC.YAxis width="auto" {...AXIS} />
                          <ChartTooltip
                            {...(effectiveType === 'line' ? { cursor: false } : {})}
                            content={
                              <ChartTooltipContent
                                indicator={effectiveType === 'line' ? 'line' : 'dot'}
                                labelFormatter={(_v, payload) => {
                                  const pt = payload?.[0]?.payload as { label?: string } | undefined;
                                  return pt?.label ?? '';
                                }}
                              />
                            }
                          />
                          {effectiveType === 'line' ? (
                            <RC.Line
                              dataKey="value"
                              type="monotone"
                              stroke="var(--color-value)"
                              strokeWidth={1.5}
                              dot={seriesData.length === 1 || seriesData.some((pt) => pt.value === null)}
                              connectNulls={false}
                              isAnimationActive={false}
                            />
                          ) : (
                            <RC.Bar
                              dataKey="value"
                              fill="var(--color-value)"
                              maxBarSize={24}
                              radius={[4, 4, 0, 0]}
                              isAnimationActive={false}
                            />
                          )}
                        </SeriesChart>
                      )}
                    </ChartContainer>
                  </div>
                  <table className="sr-only">
                    <caption>{caption}</caption>
                    <thead>
                      <tr>
                        <th scope="col">{tableHeaders[0]}</th>
                        <th scope="col">{tableHeaders[1]}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {tableRows.map((r) => (
                        <tr key={r.key}>
                          <th scope="row">{r.label}</th>
                          <td>{r.value}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </>
              )}
              {plottedCount > MAX_ROWS && (
                <p className="text-xs text-muted-foreground">
                  图表显示前 {MAX_ROWS} 个数据点，共 {plottedCount} 个
                </p>
              )}
            </div>
          )}
        </Tabs.TabsContent>
      </Tabs.Tabs>
      {result.sql && (
        <Col.Collapsible>
          <Col.CollapsibleTrigger className="group flex w-full cursor-pointer items-center gap-1 text-left text-xs text-muted-foreground">
            <ChevronRight
              className="size-3.5 shrink-0 transition-transform group-aria-expanded:rotate-90"
              aria-hidden="true"
            />
            查看执行 SQL
          </Col.CollapsibleTrigger>
          <Col.CollapsibleContent>
            <div className="pt-2">
              <CodeBlock code={result.sql} maxHeight="12rem" />
            </div>
          </Col.CollapsibleContent>
        </Col.Collapsible>
      )}
      <Col.Collapsible>
        <Col.CollapsibleTrigger className="group flex w-full cursor-pointer items-center gap-1 text-left text-xs text-muted-foreground">
          <ChevronRight
            className="size-3.5 shrink-0 transition-transform group-aria-expanded:rotate-90"
            aria-hidden="true"
          />
          查看原始结果
        </Col.CollapsibleTrigger>
        <Col.CollapsibleContent>
          <div className="pt-2">
            <JsonBlock value={result} maxHeight="16rem" />
          </div>
        </Col.CollapsibleContent>
      </Col.Collapsible>
    </div>
  );
}

export function DataDomainPendingApprovalCard({ approval }: { approval: DD.DataDomainPendingApproval }) {
  return (
    <div
      role="alert"
      data-hover="shadow"
      className="fade-in cds-card-surface flex min-w-0 flex-col gap-2 rounded-card bg-surface px-3 py-2.5"
    >
      <div className="flex flex-wrap items-center gap-2">
        <CircleAlert className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
        <StatusBadge tone="warn">等待查询审批</StatusBadge>
        <span className="min-w-0 flex-1 text-sm text-fg [overflow-wrap:anywhere]">
          {approval.message || '查询已提交审批'}
        </span>
        {approval.dataDomainId && (
          <Link
            to="/data-domains/$dataDomainId"
            params={{ dataDomainId: approval.dataDomainId }}
            className={buttonVariants({ variant: 'outline', size: 'sm' })}
          >
            去数据域审批
          </Link>
        )}
      </div>
      <p className="text-xs text-muted-foreground">
        在数据域审批通过后，请让助手在当前会话重新执行相同 SQL 以继续查询。
      </p>
      {approval.sql && (
        <pre className="max-h-36 overflow-auto rounded-item bg-code p-2.5 font-mono text-xs whitespace-pre-wrap break-words text-fg">
          {approval.sql}
        </pre>
      )}
    </div>
  );
}
