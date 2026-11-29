import { ChartColumn, ChevronRight, Table2 } from 'lucide-react';
import { useId, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart,
  Scatter,
  ScatterChart,
  XAxis,
  YAxis,
} from 'recharts';
import {
  aggregateChartData,
  type ChartAggregation,
  type ChartType,
  chartPlan,
  type DataDomainQueryResult,
  formatCell,
  inferColumnTypes,
  scatterChartData,
  suggestChartType,
} from '../../../lib/data-domain-result.js';
import { JsonBlock } from '../../code-block.js';
import { type DataColumn, DataTable } from '../../data-table.js';
import { FormField, SelectInput } from '../../form-fields.js';
import { type ChartConfig, ChartContainer } from '../../ui/chart.js';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../ui/collapsible.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../ui/tabs.js';

const MAX_ROWS = 200;
const AGGREGATION_LABELS: Record<ChartAggregation, string> = {
  none: '不聚合',
  sum: '求和',
  avg: '平均',
  count: '计数',
  min: '最小',
  max: '最大',
};
const CHART_TYPE_LABELS: Record<ChartType, string> = {
  bar: '柱状图',
  line: '折线图',
  scatter: '散点图',
};
const toOpts = <T extends string>(map: Record<T, string>) =>
  (Object.keys(map) as T[]).map((value) => ({ value, label: map[value] }));
const AGGREGATION_OPTIONS = toOpts(AGGREGATION_LABELS);
const CHART_TYPE_OPTIONS = toOpts(CHART_TYPE_LABELS);
const CHART_MARGIN = { top: 8, right: 8, bottom: 0, left: 8 };

export function DataDomainResultView({ result }: { result: DataDomainQueryResult }) {
  const [view, setView] = useState<'table' | 'chart'>('table');
  const effectiveRows = result.rows;
  const isEmpty = effectiveRows.length === 0;
  const plan = chartPlan(result.columns, effectiveRows);
  const dimensionColumns = [...plan.dimensions, ...plan.measures];
  const defaultDim = dimensionColumns[0];
  const defaultMeasure =
    plan.measures.find((c) => c.index !== defaultDim?.index) ?? plan.measures[0];
  const [dimension, setDimension] = useState(String(defaultDim?.index ?? ''));
  const [measure, setMeasure] = useState(String(defaultMeasure?.index ?? ''));
  const [aggregation, setAggregation] = useState<ChartAggregation>('none');
  const [chartTypeChoice, setChartTypeChoice] = useState<ChartType | null>(null);
  const fieldId = useId();

  const sliced = effectiveRows.length > MAX_ROWS;
  const dimCol = dimensionColumns.find((c) => String(c.index) === dimension);
  const measCol = plan.measures.find((c) => String(c.index) === measure);
  const types = inferColumnTypes(result.columns, effectiveRows);

  const columns: DataColumn<{ key: string; cells: unknown[] }>[] = result.columns.map(
    (name, index) => ({
      id: `c${index}`,
      header: name,
      numeric: types[index] === 'number',
      cell: (row) => formatCell(row.cells[index]),
    }),
  );
  const rows = effectiveRows
    .slice(0, MAX_ROWS)
    .map((cells, index) => ({ key: String(index), cells }));

  const hasColumns = dimCol !== undefined && measCol !== undefined;
  const chartable = hasColumns && dimCol.index !== measCol.index;
  const scatterValid =
    chartable && types[dimCol.index] === 'number' && types[measCol.index] === 'number';
  const suggestedType = suggestChartType(
    result.columns,
    effectiveRows,
    dimCol?.index ?? -1,
    measCol?.index ?? -1,
  );
  const selectedType = chartTypeChoice ?? suggestedType;
  const scatterFallback = selectedType === 'scatter' && !scatterValid;
  const effectiveType = scatterFallback ? 'bar' : selectedType;
  const chartPoints = chartable
    ? aggregateChartData(effectiveRows, dimCol.index, measCol.index, aggregation)
    : [];
  const seriesData = chartPoints
    .slice(0, MAX_ROWS)
    .map((point, position) => ({ position, ...point }));
  const scatterPoints =
    scatterValid && effectiveType === 'scatter'
      ? scatterChartData(effectiveRows, dimCol.index, measCol.index)
      : [];
  const scatterData = scatterPoints.slice(0, MAX_ROWS);
  const plottedCount = effectiveType === 'scatter' ? scatterPoints.length : chartPoints.length;
  const chartConfig = {
    value: { label: measCol?.name ?? '值', color: 'var(--color-chart-runs)' },
  } satisfies ChartConfig;
  const dimName = dimCol?.name ?? '';
  const measName = measCol?.name ?? '';
  const truncatedCaption =
    plottedCount > MAX_ROWS ? `，仅显示前 ${MAX_ROWS} 个点，共 ${plottedCount} 个` : '';
  const chartCaption =
    effectiveType === 'scatter'
      ? `散点图，维度 ${dimName}，度量 ${measName}，散点不聚合${truncatedCaption}`
      : `${CHART_TYPE_LABELS[effectiveType]}，维度 ${dimName}，度量 ${measName}，聚合方式 ${AGGREGATION_LABELS[aggregation]}${truncatedCaption}`;
  const chartTableHeaders =
    effectiveType === 'scatter'
      ? [`${dimName}(X)`, `${measName}(Y)`]
      : [dimName, `${AGGREGATION_LABELS[aggregation]}(${measName})`];
  const chartTableRows =
    effectiveType === 'scatter'
      ? scatterData.map((p, i) => ({
          key: String(i),
          label: formatCell(p.x),
          value: formatCell(p.y),
        }))
      : seriesData.map((p, i) => ({ key: String(i), label: p.label, value: formatCell(p.value) }));
  const chartRendered =
    effectiveType === 'scatter' ? scatterPoints.length > 0 : chartable && seriesData.length > 0;

  const controls = [
    {
      id: 'dimension',
      label: '维度',
      aria: '图表维度',
      cls: 'w-44',
      value: dimension,
      onChange: setDimension,
      options: dimensionColumns.map((c) => ({ value: String(c.index), label: c.name })),
    },
    {
      id: 'measure',
      label: '度量',
      aria: '图表度量',
      cls: 'w-44',
      value: measure,
      onChange: setMeasure,
      options: plan.measures.map((c) => ({ value: String(c.index), label: c.name })),
    },
    {
      id: 'aggregation',
      label: '聚合方式',
      aria: '图表聚合方式',
      cls: 'w-36',
      disabled: effectiveType === 'scatter',
      value: effectiveType === 'scatter' ? '__scatter__' : aggregation,
      onChange: (v: string) => v !== '__scatter__' && setAggregation(v as ChartAggregation),
      options:
        effectiveType === 'scatter'
          ? [{ value: '__scatter__', label: '散点不聚合' }, ...AGGREGATION_OPTIONS]
          : AGGREGATION_OPTIONS,
    },
    {
      id: 'type',
      label: '图表类型',
      aria: '图表类型',
      cls: 'w-32',
      value: effectiveType,
      onChange: (v: string) => setChartTypeChoice(v as ChartType),
      options: CHART_TYPE_OPTIONS,
    },
  ];

  const seriesAxes = (
    <>
      <CartesianGrid vertical={false} />
      <XAxis
        dataKey="position"
        tickLine={false}
        axisLine={false}
        tickMargin={8}
        minTickGap={24}
        tickFormatter={(v: number) => seriesData[v]?.label ?? ''}
      />
      <YAxis width="auto" axisLine={false} tickLine={false} tickMargin={8} />
    </>
  );

  return (
    <div className="flex min-w-0 flex-col gap-2">
      {sliced || result.truncated ? (
        <p className="text-xs text-muted-foreground">
          {sliced
            ? view === 'table'
              ? `显示前 ${MAX_ROWS} 行，共 ${result.rowCount} 行`
              : `表格显示前 ${MAX_ROWS} 行，图表基于全部 ${result.rowCount} 行`
            : null}
          {sliced && result.truncated ? ' · ' : null}
          {result.truncated ? '结果已达查询上限，已截断' : null}
        </p>
      ) : null}
      <Tabs value={view} onValueChange={setView} className="min-w-0">
        <TabsList aria-label="结果视图">
          <TabsTrigger value="table">
            <Table2 aria-hidden="true" />
            表格
          </TabsTrigger>
          <TabsTrigger value="chart">
            <ChartColumn aria-hidden="true" />
            图表
          </TabsTrigger>
        </TabsList>
        <TabsContent value="table">
          <DataTable
            rows={rows}
            columns={columns}
            rowKey={(r) => r.key}
            label="查询结果"
            empty="查询无结果"
            hideRowCount={sliced}
          />
        </TabsContent>
        <TabsContent value="chart">
          {isEmpty ? (
            <p className="text-xs text-muted-foreground">查询无结果</p>
          ) : hasColumns ? (
            <div className="flex min-w-0 flex-col gap-2">
              <div className="flex flex-wrap items-end gap-3">
                {controls.map((c) => (
                  <FormField
                    key={c.id}
                    label={c.label}
                    htmlFor={`${fieldId}-${c.id}`}
                    className={c.cls}
                  >
                    <SelectInput
                      id={`${fieldId}-${c.id}`}
                      aria-label={c.aria}
                      disabled={c.disabled}
                      value={c.value}
                      onValueChange={c.onChange}
                      options={c.options}
                    />
                  </FormField>
                ))}
              </div>
              <p className="text-xs text-muted-foreground">
                {effectiveType === 'scatter'
                  ? `X：${dimName}，Y：${measName}。`
                  : !chartable
                    ? '维度和度量不能是同一列。'
                    : aggregation === 'none'
                      ? '不聚合：每行一个数据点。'
                      : aggregation === 'count'
                        ? `按 ${dimName} 计数（每个分组的有效数值个数）。`
                        : `按 ${dimName} ${AGGREGATION_LABELS[aggregation]}。`}
              </p>
              {scatterFallback ? (
                <p className="text-xs text-muted-foreground">散点图需要两个不同的数值列。</p>
              ) : null}
              {(
                effectiveType === 'scatter'
                  ? scatterPoints.length === 0
                  : chartable && seriesData.length === 0
              ) ? (
                <p className="text-xs text-muted-foreground">没有可绘制的数据点</p>
              ) : chartRendered ? (
                <div aria-hidden="true">
                  <ChartContainer config={chartConfig} className="aspect-auto h-64 w-full">
                    {effectiveType === 'scatter' ? (
                      <ScatterChart accessibilityLayer={false} margin={CHART_MARGIN}>
                        <CartesianGrid />
                        <XAxis
                          type="number"
                          dataKey="x"
                          tickLine={false}
                          axisLine={false}
                          tickMargin={8}
                        />
                        <YAxis
                          type="number"
                          dataKey="y"
                          width="auto"
                          axisLine={false}
                          tickLine={false}
                          tickMargin={8}
                        />
                        <Scatter
                          data={scatterData}
                          fill="var(--color-value)"
                          isAnimationActive={false}
                        />
                      </ScatterChart>
                    ) : effectiveType === 'line' ? (
                      <LineChart accessibilityLayer={false} data={seriesData} margin={CHART_MARGIN}>
                        {seriesAxes}
                        <Line
                          dataKey="value"
                          type="monotone"
                          stroke="var(--color-value)"
                          strokeWidth={1.5}
                          dot={
                            seriesData.length === 1 || seriesData.some((pt) => pt.value === null)
                          }
                          connectNulls={false}
                          isAnimationActive={false}
                        />
                      </LineChart>
                    ) : (
                      <BarChart accessibilityLayer={false} data={seriesData} margin={CHART_MARGIN}>
                        {seriesAxes}
                        <Bar
                          dataKey="value"
                          fill="var(--color-value)"
                          maxBarSize={24}
                          radius={[4, 4, 0, 0]}
                          isAnimationActive={false}
                        />
                      </BarChart>
                    )}
                  </ChartContainer>
                </div>
              ) : null}
              {chartRendered ? (
                <table className="sr-only">
                  <caption>{chartCaption}</caption>
                  <thead>
                    <tr>
                      <th scope="col">{chartTableHeaders[0]}</th>
                      <th scope="col">{chartTableHeaders[1]}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {chartTableRows.map((row) => (
                      <tr key={row.key}>
                        <th scope="row">{row.label}</th>
                        <td>{row.value}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : null}
              {plottedCount > MAX_ROWS ? (
                <p className="text-xs text-muted-foreground">
                  图表显示前 {MAX_ROWS} 个数据点，共 {plottedCount} 个
                </p>
              ) : null}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">没有可用于图表的维度与度量。</p>
          )}
        </TabsContent>
      </Tabs>
      <Collapsible>
        <CollapsibleTrigger className="group flex w-full cursor-pointer items-center gap-1 text-left text-xs text-muted-foreground">
          <ChevronRight
            className="size-3.5 shrink-0 transition-transform group-aria-expanded:rotate-90"
            aria-hidden="true"
          />
          查看原始结果
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="pt-2">
            <JsonBlock value={result} maxHeight="16rem" />
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}
