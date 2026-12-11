import { useIsStreaming } from '@openuidev/react-lang';
import { Component, type ComponentType, lazy, type ReactNode, Suspense } from 'react';

import { CARD_RENDERERS } from './cards.js';
import { CONTENT_RENDERERS } from './content.js';
import { DATA_RENDERERS } from './data.js';
import { FORM_RENDERERS } from './forms.js';
import { LAYOUT_RENDERERS } from './layout.js';
import type { AnyRenderer, RenderProps } from './shared.js';

const CHART_NAMES =
  'BarChart,LineChart,AreaChart,HorizontalBarChart,RadarChart,PieChart,RadialChart,SingleStackedBarChart,ScatterChart'.split(
    ',',
  );
const NULL_NAMES =
  'Series,Slice,Point,ScatterSeries,Col,SnippetCardItem,OverviewCardItem,ContextCardItem,CompositeCardItem,VisualCardItem,TabItem,AccordionItem,SectionItem,StepsItem,ListItem,FollowUpItem,SelectItem,CheckBoxItem,RadioItem,SwitchItem,ChipItem,OptionCard'.split(
    ',',
  );
const NULL: AnyRenderer = () => null;
const CHART_FALLBACK = <div className="h-48 animate-pulse rounded-lg bg-sunken" />;

let chartsPromise: Promise<typeof import('./charts.js')> | undefined;
const lazyCharts = new Map<string, ReturnType<typeof lazy<AnyRenderer>>>();
const loadCharts = () =>
  (chartsPromise ??= import('./charts.js').catch((err) => {
    chartsPromise = undefined;
    lazyCharts.clear();
    throw err;
  }));
const getLazyChart = (name: string) => {
  const hit = lazyCharts.get(name);
  if (hit) return hit;
  const comp = lazy<AnyRenderer>(async () => ({ default: (await loadCharts()).CHART_RENDERERS[name] ?? NULL }));
  lazyCharts.set(name, comp);
  return comp;
};
const chartPropsKey = (props: unknown) => {
  try {
    return JSON.stringify(props ?? null);
  } catch {
    return '__unserializable__';
  }
};

type BoundaryProps = { propsValue: unknown; children: ReactNode };
type BoundaryState = { error: unknown; failedProps: unknown; failedKey: string | null };

class ChartErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { error: null, failedProps: null, failedKey: null };
  static getDerivedStateFromError = (error: unknown): Partial<BoundaryState> => ({
    error: error ?? new Error('Chart render failed'),
    failedProps: null,
    failedKey: null,
  });
  static getDerivedStateFromProps = (p: BoundaryProps, s: BoundaryState): Partial<BoundaryState> | null => {
    if (s.error === null) return null;
    if (s.failedKey === null) return { failedProps: p.propsValue, failedKey: chartPropsKey(p.propsValue) };
    if (Object.is(p.propsValue, s.failedProps)) return null;
    return chartPropsKey(p.propsValue) !== s.failedKey ? { error: null, failedProps: null, failedKey: null } : null;
  };
  render() {
    return this.state.error !== null ? (
      <div
        role="alert"
        className="flex h-48 items-center justify-center rounded-card border border-line bg-sunken px-4 text-sm text-muted-foreground"
      >
        图表渲染失败
      </div>
    ) : (
      this.props.children
    );
  }
}

const lazyChart = (name: string): AnyRenderer =>
  function LazyChartShell(props: RenderProps<never>) {
    const streaming = useIsStreaming();
    const LazyChart = getLazyChart(name);
    const body = (
      <Suspense fallback={CHART_FALLBACK}>
        <LazyChart {...props} />
      </Suspense>
    );
    return streaming ? body : <ChartErrorBoundary propsValue={props.props}>{body}</ChartErrorBoundary>;
  };

export const OPENUI_RENDERERS: Record<string, ComponentType<RenderProps<unknown>>> = {
  ...Object.fromEntries(NULL_NAMES.map((name) => [name, NULL])),
  ...CONTENT_RENDERERS,
  ...Object.fromEntries(CHART_NAMES.map((name) => [name, lazyChart(name)])),
  ...DATA_RENDERERS,
  ...CARD_RENDERERS,
  ...LAYOUT_RENDERERS,
  ...FORM_RENDERERS,
} as Record<string, ComponentType<RenderProps<unknown>>>;
