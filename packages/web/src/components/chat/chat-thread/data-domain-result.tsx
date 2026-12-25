import { Link } from '@tanstack/react-router';
import { ChartColumn, ChevronRight, CircleAlert, Download, Table2 } from 'lucide-react';
import { type PointerEvent, type ReactNode, useId, useState } from 'react';

import { downloadBlob } from '../../../lib/browser-files.js';
import * as DD from '../../../lib/data-domain-result.js';
import { CodeBlock, JsonBlock } from '../../code-block.js';
import { type DataColumn, DataTable } from '../../data-table.js';
import { toOpts } from '../../filter-select.js';
import { StatusBadge } from '../../status-badge.js';
import {
  buildBarPath,
  buildLinePath,
  ChartTooltipBox,
  computeNiceDomain,
  estimateLeftMargin,
  formatTickValue,
  formatTooltipValue,
  nearestIndex,
  nearestScatterIndex,
  pickTickIndices,
  plotBounds,
  scaleLinear,
  truncateLabel,
  useChartWidth,
} from '../../svg-chart.js';
import { Button, buttonVariants } from '../../ui/button.js';
import * as Col from '../../ui/collapsible.js';
import { Field, FieldLabel } from '../../ui/field.js';
import * as S from '../../ui/select.js';
import * as Tabs from '../../ui/tabs.js';

const MAX_ROWS = 200;
const PLOT_HEIGHT = 256;
const SERIES_COLOR = 'var(--color-chart-runs)';
const AGG: Record<DD.ChartAggregation, string> = {
  none: '不聚合',
  sum: '求和',
  avg: '平均',
  count: '计数',
  min: '最小',
  max: '最大',
};
const TYPE: Record<DD.ChartType, string> = { bar: '柱状图', line: '折线图', scatter: '散点图' };
const [AGG_ITEMS, TYPE_ITEMS] = [toOpts(AGG), toOpts(TYPE)];

const Disclosure = ({ label, children }: { label: string; children: ReactNode }) => (
  <Col.Collapsible>
    <Col.CollapsibleTrigger className="group flex w-full cursor-pointer items-center gap-1 text-left text-xs text-muted-foreground">
      <ChevronRight
        className="size-3.5 shrink-0 transition-transform group-aria-expanded:rotate-90"
        aria-hidden="true"
      />
      {label}
    </Col.CollapsibleTrigger>
    <Col.CollapsibleContent>
      <div className="pt-2">{children}</div>
    </Col.CollapsibleContent>
  </Col.Collapsible>
);

function DataDomainSeriesChart({
  kind,
  data,
  valueLabel,
}: {
  kind: 'bar' | 'line';
  data: readonly { position: number; label: string; value: number | null }[];
  valueLabel: string;
}) {
  const { ref, width } = useChartWidth(560);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const values = data.flatMap((pt) => (pt.value === null ? [] : [pt.value]));
  const domain = computeNiceDomain(values, { includeZero: true });
  const left = estimateLeftMargin(domain.ticks.map(formatTickValue), 38, 64);
  const bounds = plotBounds(width, PLOT_HEIGHT, { top: 10, right: 12, bottom: 28, left });
  const yAt = (v: number) => scaleLinear(v, domain.min, domain.max, bounds.bottom, bounds.top);
  const baselineY = yAt(0);
  const bandW = data.length > 0 ? bounds.plotW / data.length : 0;
  const xAt = (i: number) =>
    kind === 'bar'
      ? bounds.left + (i + 0.5) * bandW
      : data.length <= 1
        ? bounds.left + bounds.plotW / 2
        : bounds.left + (i / (data.length - 1)) * bounds.plotW;
  const xTicks = pickTickIndices(data.length, bounds.plotW, 64);
  const showAllDots = kind === 'line' && (data.length === 1 || data.some((pt) => pt.value === null));
  const lineCoords =
    kind === 'line'
      ? data.map((pt, i) => (pt.value === null ? null : { position: pt.position, x: xAt(i), y: yAt(pt.value) }))
      : [];
  const lineD = kind === 'line' ? buildLinePath(lineCoords) : '';
  const barW = Math.max(1, Math.min(24, bandW * 0.65));

  const handleMove = (e: PointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    setHoverIdx(
      nearestIndex(e.clientX - rect.left, bounds.left, bounds.plotW, data.length, kind === 'bar' ? 'band' : 'point'),
    );
  };

  const active = hoverIdx !== null ? data[hoverIdx] : undefined;
  const activeX = hoverIdx !== null ? xAt(hoverIdx) : 0;
  const activeY = active && active.value !== null ? yAt(active.value) : baselineY;

  return (
    <div ref={ref} className="relative h-64 w-full text-xs">
      <svg
        width={width}
        height={PLOT_HEIGHT}
        viewBox={`0 0 ${width} ${PLOT_HEIGHT}`}
        className="block w-full overflow-visible"
        focusable="false"
        onPointerMove={handleMove}
        onPointerLeave={() => setHoverIdx(null)}
      >
        {domain.ticks.map((tick) => {
          const y = yAt(tick);
          return (
            <g key={tick}>
              <line
                x1={bounds.left}
                x2={bounds.right}
                y1={y}
                y2={y}
                stroke="var(--color-border)"
                strokeOpacity={tick === 0 && domain.min < 0 ? 1 : 0.6}
              />
              <text
                x={bounds.left - 8}
                y={y}
                textAnchor="end"
                dominantBaseline="middle"
                fill="var(--color-muted-foreground)"
              >
                {formatTickValue(tick)}
              </text>
            </g>
          );
        })}

        {kind === 'bar' && active && hoverIdx !== null && (
          <rect
            x={bounds.left + hoverIdx * bandW}
            y={bounds.top}
            width={bandW}
            height={bounds.plotH}
            fill="var(--color-muted)"
          />
        )}

        {kind === 'bar' ? (
          data.map((pt, i) => {
            if (pt.value === null) return null;
            const vy = yAt(pt.value);
            const downward = pt.value < 0;
            const y = downward ? baselineY : vy;
            const h = Math.abs(baselineY - vy);
            const d = buildBarPath(xAt(i) - barW / 2, y, barW, h, 4, downward);
            return d ? <path key={pt.position} d={d} fill={SERIES_COLOR} /> : null;
          })
        ) : (
          <>
            {lineD && <path d={lineD} fill="none" stroke={SERIES_COLOR} strokeWidth={1.5} strokeLinejoin="round" />}
            {showAllDots &&
              lineCoords.map((c) =>
                c ? <circle key={c.position} cx={c.x} cy={c.y} r={3} fill={SERIES_COLOR} /> : null,
              )}
          </>
        )}

        {xTicks.map((i) => {
          const pt = data[i];
          if (!pt) return null;
          const anchor =
            kind === 'bar' || data.length === 1
              ? 'middle'
              : i === 0
                ? 'start'
                : i === data.length - 1
                  ? 'end'
                  : 'middle';
          return (
            <text
              key={pt.position}
              x={xAt(i)}
              y={bounds.bottom + 18}
              textAnchor={anchor}
              fill="var(--color-muted-foreground)"
            >
              {truncateLabel(pt.label)}
            </text>
          );
        })}

        {kind === 'line' && active && (
          <g>
            <line
              x1={activeX}
              x2={activeX}
              y1={bounds.top}
              y2={bounds.bottom}
              stroke="var(--color-border)"
              strokeDasharray="3 3"
            />
            {active.value !== null && (
              <circle
                cx={activeX}
                cy={activeY}
                r={3.5}
                fill={SERIES_COLOR}
                stroke="var(--color-surface)"
                strokeWidth={1.5}
              />
            )}
          </g>
        )}
      </svg>

      {active && (
        <ChartTooltipBox
          x={activeX}
          y={activeY}
          width={width}
          height={PLOT_HEIGHT}
          label={active.label}
          indicator={kind === 'line' ? 'line' : 'dot'}
          rows={[{ key: 'value', label: valueLabel, value: formatTooltipValue(active.value), color: SERIES_COLOR }]}
        />
      )}
    </div>
  );
}

function DataDomainScatterChart({
  data,
  xLabel,
  yLabel,
}: {
  data: readonly { position: number; x: number; y: number }[];
  xLabel: string;
  yLabel: string;
}) {
  const { ref, width } = useChartWidth(560);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const xDomain = computeNiceDomain(
    data.map((pt) => pt.x),
    { includeZero: false },
  );
  const yDomain = computeNiceDomain(
    data.map((pt) => pt.y),
    { includeZero: false },
  );
  const left = estimateLeftMargin(yDomain.ticks.map(formatTickValue), 38, 64);
  const bounds = plotBounds(width, PLOT_HEIGHT, { top: 10, right: 16, bottom: 28, left });
  const xAt = (v: number) => scaleLinear(v, xDomain.min, xDomain.max, bounds.left, bounds.right);
  const yAt = (v: number) => scaleLinear(v, yDomain.min, yDomain.max, bounds.bottom, bounds.top);
  const coords = data.map((pt) => ({ position: pt.position, x: xAt(pt.x), y: yAt(pt.y) }));

  const handleMove = (e: PointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    setHoverIdx(nearestScatterIndex(e.clientX - rect.left, e.clientY - rect.top, coords));
  };

  const active = hoverIdx !== null ? data[hoverIdx] : undefined;
  const activeCoord = hoverIdx !== null ? coords[hoverIdx] : undefined;

  return (
    <div ref={ref} className="relative h-64 w-full text-xs">
      <svg
        width={width}
        height={PLOT_HEIGHT}
        viewBox={`0 0 ${width} ${PLOT_HEIGHT}`}
        className="block w-full overflow-visible"
        focusable="false"
        onPointerMove={handleMove}
        onPointerLeave={() => setHoverIdx(null)}
      >
        {yDomain.ticks.map((tick) => {
          const y = yAt(tick);
          return (
            <g key={`y-${tick}`}>
              <line x1={bounds.left} x2={bounds.right} y1={y} y2={y} stroke="var(--color-border)" strokeOpacity={0.6} />
              <text
                x={bounds.left - 8}
                y={y}
                textAnchor="end"
                dominantBaseline="middle"
                fill="var(--color-muted-foreground)"
              >
                {formatTickValue(tick)}
              </text>
            </g>
          );
        })}

        {xDomain.ticks.map((tick) => {
          const x = xAt(tick);
          return (
            <g key={`x-${tick}`}>
              <line x1={x} x2={x} y1={bounds.top} y2={bounds.bottom} stroke="var(--color-border)" strokeOpacity={0.6} />
              <text x={x} y={bounds.bottom + 18} textAnchor="middle" fill="var(--color-muted-foreground)">
                {formatTickValue(tick)}
              </text>
            </g>
          );
        })}

        {activeCoord && (
          <g>
            <line
              x1={activeCoord.x}
              x2={activeCoord.x}
              y1={bounds.top}
              y2={bounds.bottom}
              stroke="var(--color-border)"
              strokeDasharray="3 3"
            />
            <line
              x1={bounds.left}
              x2={bounds.right}
              y1={activeCoord.y}
              y2={activeCoord.y}
              stroke="var(--color-border)"
              strokeDasharray="3 3"
            />
          </g>
        )}

        {coords.map((pt) => {
          const isActive = active?.position === pt.position;
          return (
            <circle
              key={pt.position}
              cx={pt.x}
              cy={pt.y}
              r={isActive ? 5 : 3.5}
              fill={SERIES_COLOR}
              fillOpacity={isActive ? 1 : 0.85}
              stroke={isActive ? 'var(--color-surface)' : 'none'}
              strokeWidth={isActive ? 1.5 : 0}
            />
          );
        })}
      </svg>

      {active && activeCoord && (
        <ChartTooltipBox
          x={activeCoord.x}
          y={activeCoord.y}
          width={width}
          height={PLOT_HEIGHT}
          indicator="dot"
          rows={[
            { key: 'x', label: xLabel, value: formatTooltipValue(active.x), color: SERIES_COLOR },
            { key: 'y', label: yLabel, value: formatTooltipValue(active.y), color: SERIES_COLOR },
          ]}
        />
      )}
    </div>
  );
}

export function DataDomainResultView({ result }: { result: DD.DataDomainQueryResult }) {
  const [view, setView] = useState<'table' | 'chart'>('table');
  const rowsAll = result.rows;
  const plan = DD.chartPlan(result.columns, rowsAll);
  const dimCols = [...plan.dimensions, ...plan.measures];
  const defaultDim = dimCols[0];
  const defaultMeasure = plan.measures.find((c) => c.index !== defaultDim?.index) ?? plan.measures[0];
  const [dimension, setDimension] = useState(String(defaultDim?.index ?? ''));
  const [measure, setMeasure] = useState(String(defaultMeasure?.index ?? ''));
  const [agg, setAgg] = useState<DD.ChartAggregation>('none');
  const [typeChoice, setTypeChoice] = useState<DD.ChartType | null>(null);
  const fieldId = useId();

  const sliced = rowsAll.length > MAX_ROWS;
  const dimCol = dimCols.find((c) => String(c.index) === dimension) ?? defaultDim;
  const measureCol = plan.measures.find((c) => String(c.index) === measure) ?? defaultMeasure;
  const types = DD.inferColumnTypes(result.columns, rowsAll);
  const columns: DataColumn<{ key: string; cells: unknown[] }>[] = result.columns.map((header, i) => ({
    id: `c${i}`,
    header,
    numeric: types[i] === 'number',
    cell: (row) => DD.formatCell(row.cells[i]),
  }));

  const chartable = dimCol !== undefined && measureCol !== undefined && dimCol.index !== measureCol.index;
  const scatterValid = chartable && types[dimCol.index] === 'number' && types[measureCol.index] === 'number';
  const pickedType =
    typeChoice ?? DD.suggestChartType(result.columns, rowsAll, dimCol?.index ?? -1, measureCol?.index ?? -1);
  const scatterFallback = pickedType === 'scatter' && !scatterValid;
  const effectiveType = scatterFallback ? 'bar' : pickedType;
  const isScatter = effectiveType === 'scatter';
  const chartPoints = chartable ? DD.aggregateChartData(rowsAll, dimCol.index, measureCol.index, agg) : [];
  const seriesData = chartPoints.slice(0, MAX_ROWS).map((pt, position) => ({ position, ...pt }));
  const scatterPoints = scatterValid && isScatter ? DD.scatterChartData(rowsAll, dimCol.index, measureCol.index) : [];
  const scatterData = scatterPoints.slice(0, MAX_ROWS).map((pt, position) => ({ position, ...pt }));
  const plottedCount = isScatter ? scatterPoints.length : chartPoints.length;
  const [dimName, measureName] = [dimCol?.name ?? '', measureCol?.name ?? ''];
  const truncNote = plottedCount > MAX_ROWS ? `，仅显示前 ${MAX_ROWS} 个点，共 ${plottedCount} 个` : '';
  const tableRows = isScatter
    ? scatterData.map((pt, i) => [String(i), DD.formatCell(pt.x), DD.formatCell(pt.y)] as const)
    : seriesData.map((pt, i) => [String(i), pt.label, DD.formatCell(pt.value)] as const);
  const hint = isScatter
    ? `X：${dimName}，Y：${measureName}。`
    : !chartable
      ? '维度和度量不能是同一列。'
      : agg === 'none'
        ? '不聚合：每行一个数据点。'
        : agg === 'count'
          ? `按 ${dimName} 计数（每个分组的有效数值个数）。`
          : `按 ${dimName} ${AGG[agg]}。`;
  const selects = [
    [
      'dimension',
      '维度',
      '图表维度',
      'w-44',
      String(dimCol?.index ?? ''),
      dimCols.map((c) => ({ value: String(c.index), label: c.name })),
      setDimension,
      false,
      undefined,
    ],
    [
      'measure',
      '度量',
      '图表度量',
      'w-44',
      String(measureCol?.index ?? ''),
      plan.measures.map((c) => ({ value: String(c.index), label: c.name })),
      setMeasure,
      false,
      undefined,
    ],
    [
      'aggregation',
      '聚合方式',
      '图表聚合方式',
      'w-36',
      agg,
      AGG_ITEMS,
      (v: string) => setAgg(v as DD.ChartAggregation),
      isScatter,
      isScatter ? '散点不聚合' : undefined,
    ],
    [
      'type',
      '图表类型',
      '图表类型',
      'w-32',
      effectiveType,
      TYPE_ITEMS,
      (v: string) => setTypeChoice(v as DD.ChartType),
      false,
      undefined,
    ],
  ] as const;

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
              <Table2 aria-hidden="true" /> 表格
            </Tabs.TabsTrigger>
            <Tabs.TabsTrigger value="chart">
              <ChartColumn aria-hidden="true" /> 图表
            </Tabs.TabsTrigger>
          </Tabs.TabsList>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={result.columns.length === 0}
            onClick={() =>
              downloadBlob(
                new Blob([DD.formatDataDomainCsv(result.columns, rowsAll)], { type: 'text/csv;charset=utf-8' }),
                'query-result.csv',
              )
            }
          >
            <Download data-icon="inline-start" aria-hidden="true" /> 导出 CSV
          </Button>
        </div>
        <Tabs.TabsContent value="table">
          <DataTable
            rows={rowsAll.slice(0, MAX_ROWS).map((cells, i) => ({ key: String(i), cells }))}
            columns={columns}
            rowKey={(r) => r.key}
            label="查询结果"
            empty="查询无结果"
            hideRowCount={sliced}
          />
        </Tabs.TabsContent>
        <Tabs.TabsContent value="chart">
          {rowsAll.length === 0 ? (
            <p className="text-xs text-muted-foreground">查询无结果</p>
          ) : !dimCol || !measureCol ? (
            <p className="text-xs text-muted-foreground">没有可用于图表的维度与度量。</p>
          ) : (
            <div className="flex min-w-0 flex-col gap-2">
              <div className="flex flex-wrap items-end gap-3">
                {selects.map(([key, label, aria, cls, value, items, onChange, disabled, display]) => (
                  <Field key={key} className={cls}>
                    <FieldLabel htmlFor={`${fieldId}-${key}`}>{label}</FieldLabel>
                    <S.Select
                      value={value}
                      items={items}
                      disabled={disabled}
                      onValueChange={(v) => v !== null && onChange(v)}
                    >
                      <S.SelectTrigger id={`${fieldId}-${key}`} aria-label={aria} className="w-full">
                        <S.SelectValue>{display}</S.SelectValue>
                      </S.SelectTrigger>
                      <S.SelectContent>
                        <S.SelectGroup>
                          {items.map((o) => (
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
              {!(isScatter ? scatterPoints.length > 0 : chartable && seriesData.length > 0) ? (
                (isScatter || chartable) && <p className="text-xs text-muted-foreground">没有可绘制的数据点</p>
              ) : (
                <>
                  <div aria-hidden="true">
                    {isScatter ? (
                      <DataDomainScatterChart data={scatterData} xLabel={dimName || 'X'} yLabel={measureName || 'Y'} />
                    ) : (
                      <DataDomainSeriesChart kind={effectiveType} data={seriesData} valueLabel={measureName || '值'} />
                    )}
                  </div>
                  <table className="sr-only">
                    <caption>
                      {isScatter
                        ? `散点图，维度 ${dimName}，度量 ${measureName}，散点不聚合${truncNote}`
                        : `${TYPE[effectiveType]}，维度 ${dimName}，度量 ${measureName}，聚合方式 ${AGG[agg]}${truncNote}`}
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">{isScatter ? `${dimName}(X)` : dimName}</th>
                        <th scope="col">{isScatter ? `${measureName}(Y)` : `${AGG[agg]}(${measureName})`}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {tableRows.map(([k, l, v]) => (
                        <tr key={k}>
                          <th scope="row">{l}</th>
                          <td>{v}</td>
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
        <Disclosure label="查看执行 SQL">
          <CodeBlock code={result.sql} maxHeight="12rem" />
        </Disclosure>
      )}
      <Disclosure label="查看原始结果">
        <JsonBlock value={result} maxHeight="16rem" />
      </Disclosure>
    </div>
  );
}

export const DataDomainPendingApprovalCard = ({ approval }: { approval: DD.DataDomainPendingApproval }) => (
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
          search={{ tab: 'approvals' }}
          className={buttonVariants({ variant: 'outline', size: 'sm' })}
        >
          去数据域审批
        </Link>
      )}
    </div>
    <p className="text-xs text-muted-foreground">在数据域审批通过后，请让助手在当前会话重新执行相同 SQL 以继续查询。</p>
    {approval.sql && (
      <pre className="max-h-36 overflow-auto rounded-item bg-code p-2.5 font-mono text-xs whitespace-pre-wrap break-words text-fg">
        {approval.sql}
      </pre>
    )}
  </div>
);
