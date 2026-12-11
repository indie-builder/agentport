import { useIsStreaming } from '@openuidev/react-lang';
import { Component, type ComponentType, lazy, type ReactNode, Suspense } from 'react';

import { CARD_RENDERERS } from './cards.js';
import { CONTENT_RENDERERS } from './content.js';
import { DATA_RENDERERS } from './data.js';
import { FORM_RENDERERS } from './forms.js';
import { LAYOUT_RENDERERS } from './layout.js';
import type { AnyRenderer, RenderProps } from './shared.js';

const CHART_NAMES = [
  'BarChart',
  'LineChart',
  'AreaChart',
  'HorizontalBarChart',
  'RadarChart',
  'PieChart',
  'RadialChart',
  'SingleStackedBarChart',
  'ScatterChart',
] as const;

type ChartName = (typeof CHART_NAMES)[number];

let chartsPromise: Promise<typeof import('./charts.js')> | undefined;
const lazyCharts = new Map<ChartName, ReturnType<typeof lazy<AnyRenderer>>>();
const loadCharts = () =>
  (chartsPromise ??= import('./charts.js').catch((err) => {
    chartsPromise = undefined;
    lazyCharts.clear();
    throw err;
  }));
const getLazyChart = (name: ChartName) => {
  let comp = lazyCharts.get(name);
  if (!comp) {
    comp = lazy<AnyRenderer>(async () => {
      const { CHART_RENDERERS } = await loadCharts();
      return { default: CHART_RENDERERS[name] ?? NULL };
    });
    lazyCharts.set(name, comp);
  }
  return comp;
};
const CHART_FALLBACK = <div className="h-48 animate-pulse rounded-lg bg-sunken" />;

const NULL: AnyRenderer = () => null;

function chartPropsKey(props: unknown): string {
  try {
    return JSON.stringify(props ?? null);
  } catch {
    return '__unserializable__';
  }
}

type ChartBoundaryProps = { propsValue: unknown; children: ReactNode };
type ChartBoundaryState = { error: unknown; failedProps: unknown; failedKey: string | null };

class ChartErrorBoundary extends Component<ChartBoundaryProps, ChartBoundaryState> {
  state: ChartBoundaryState = { error: null, failedProps: null, failedKey: null };
  static getDerivedStateFromError = (error: unknown): Partial<ChartBoundaryState> => ({
    error: error ?? new Error('Chart render failed'),
    failedProps: null,
    failedKey: null,
  });
  static getDerivedStateFromProps = (
    p: ChartBoundaryProps,
    s: ChartBoundaryState,
  ): Partial<ChartBoundaryState> | null => {
    if (s.error === null) return null;
    if (s.failedKey === null) return { failedProps: p.propsValue, failedKey: chartPropsKey(p.propsValue) };
    if (Object.is(p.propsValue, s.failedProps)) return null;
    return chartPropsKey(p.propsValue) !== s.failedKey ? { error: null, failedProps: null, failedKey: null } : null;
  };
  render() {
    if (this.state.error !== null) {
      return (
        <div
          role="alert"
          className="flex h-48 items-center justify-center rounded-card border border-line bg-sunken px-4 text-sm text-muted-foreground"
        >
          图表渲染失败
        </div>
      );
    }
    return this.props.children;
  }
}

const lazyChart = (name: ChartName): AnyRenderer =>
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

const LAZY_CHART_RENDERERS: Record<string, AnyRenderer> = Object.fromEntries(
  CHART_NAMES.map((name) => [name, lazyChart(name)]),
);
const NULL_NAMES =
  'Series,Slice,Point,ScatterSeries,Col,SnippetCardItem,OverviewCardItem,ContextCardItem,CompositeCardItem,VisualCardItem,TabItem,AccordionItem,SectionItem,StepsItem,ListItem,FollowUpItem,SelectItem,CheckBoxItem,RadioItem,SwitchItem,ChipItem,OptionCard'.split(
    ',',
  );

export const OPENUI_RENDERERS: Record<string, ComponentType<RenderProps<unknown>>> = {
  ...Object.fromEntries(NULL_NAMES.map((name) => [name, NULL])),
  ...CONTENT_RENDERERS,
  ...LAZY_CHART_RENDERERS,
  ...DATA_RENDERERS,
  ...CARD_RENDERERS,
  ...LAYOUT_RENDERERS,
  ...FORM_RENDERERS,
} as Record<string, ComponentType<RenderProps<unknown>>>;
