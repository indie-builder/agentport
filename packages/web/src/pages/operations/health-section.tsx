import { useQuery } from '@tanstack/react-query';
import { CircleAlert, CircleCheck, CircleDashed, CircleX, HeartPulse, ListChecks, LoaderCircle } from 'lucide-react';
import { type ReactNode, type RefObject, useCallback, useEffect, useRef, useState } from 'react';

import { DetailInspector } from '../../components/detail-inspector.js';
import { type RecordRow, RecordRows } from '../../components/record-rows.js';
import { LoadingState } from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import * as C from '../../components/ui/card.js';
import { api, type HealthProbe, type HealthReady } from '../../lib/api.js';
import * as F from '../../lib/format.js';
import { judgeQueue } from '../../lib/health.js';
import * as Q from '../../lib/queries.js';
import { idleEmpty, RetryNote } from './_shared.js';

type State = 'pending' | 'ok' | 'warn' | 'unknown' | 'error';
type Step = { label: string; ok: boolean; detail: string; ms: number };
const META = {
  pending: ['检查中', 'default', LoaderCircle],
  ok: ['正常', 'success', CircleCheck],
  warn: ['注意', 'warn', CircleAlert],
  unknown: ['未知', 'danger', CircleX],
  error: ['不可用', 'danger', CircleX],
} as const;

const Pill = ({ state }: { state: State }) => {
  const [label, tone, Icon] = META[state];
  return (
    <StatusBadge tone={tone}>
      <Icon className={state === 'pending' ? 'size-3 animate-spin' : 'size-3'} aria-hidden="true" />
      {label}
    </StatusBadge>
  );
};

const Reason = ({ tone = 'danger', text }: { tone?: 'warn' | 'danger'; text: string }) => {
  const Icon = tone === 'warn' ? CircleAlert : CircleX;
  return (
    <div className={`flex items-start gap-1.5 text-sm ${tone === 'warn' ? 'text-warning' : 'text-danger'}`}>
      <Icon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <span className="min-w-0 break-words [overflow-wrap:anywhere]">{text}</span>
    </div>
  );
};

const unknown = (desc?: string) =>
  idleEmpty(<CircleDashed className="size-4" aria-hidden="true" />, '暂未采集到指标', desc, undefined, 'inline');
const readyOk = (p: HealthProbe<HealthReady>) =>
  p.reachable && p.httpStatus === 200 && p.body?.status === 'ok' && p.body.db === 'ok' && p.body.redis === 'ok';
const mkRows = (...a: [string, string, boolean?][]): RecordRow[] =>
  a.map(([label, value, mono = true]) => ({ label, value, mono }));

const readyErr = (r: { isPending: boolean; isError: boolean; data: HealthProbe<HealthReady> | undefined }) => {
  if (r.isPending) return null;
  const p = r.data;
  if (r.isError || !p) return '就绪检查请求失败。';
  if (!p.reachable) return p.error ?? '就绪检查端点不可达。';
  if (readyOk(p)) return null;
  const bad = [p.body?.db === 'error' && '数据库', p.body?.redis === 'error' && 'Redis'].filter(Boolean);
  return `就绪检查返回 HTTP ${p.httpStatus ?? '未知'}${bad.length ? `：${bad.join('、')} 不可用。` : '，响应体无法解析。'}`;
};

const httpProbe =
  <T,>(
    fetch: () => Promise<HealthProbe<T>>,
    isOk: (p: HealthProbe<T>) => boolean,
    fmt: (p: HealthProbe<T>) => string,
  ) =>
  async () => {
    const p = await fetch();
    return !p.reachable
      ? { ok: false, detail: p.error ?? '请求失败' }
      : { ok: isOk(p), detail: `HTTP ${p.httpStatus} · ${fmt(p)}` };
  };

const PROBES: [string, () => Promise<{ ok: boolean; detail: string }>][] = [
  [
    'GET /health/live',
    httpProbe(
      api.healthLive,
      (p) => p.httpStatus === 200,
      (p) => p.body?.status ?? '无响应体',
    ),
  ],
  [
    'GET /health/ready',
    httpProbe(api.healthReady, readyOk, (p) => (p.body ? `db=${p.body.db} · redis=${p.body.redis}` : '响应体无法解析')),
  ],
  [
    'GET /health/metrics',
    async () => {
      const m = await api.healthMetrics();
      if (!m) return { ok: false, detail: '指标端点不可达或返回非 200' };
      const miss = [!m.db && '数据库', !m.queue && '队列', !m.redis && 'Redis'].filter(Boolean);
      return {
        ok: !miss.length,
        detail: miss.length
          ? `部分指标缺失：${miss.join('、')}`
          : `队列 waiting=${m.queue?.waiting ?? 0} · Redis ${m.redis?.pingMs ?? 0} ms`,
      };
    },
  ],
];

function SmokeSheet(p: {
  open: boolean;
  onClose: () => void;
  runTrigger: number;
  triggerRef?: RefObject<HTMLButtonElement | null> | undefined;
}) {
  const [steps, setSteps] = useState<Step[]>([]);
  const [busy, setBusy] = useState(false);
  const ref = useRef({ id: 0, on: true, trig: 0 });
  useEffect(() => {
    const state = ref.current;
    state.on = true;
    return () => {
      state.on = false;
      state.id += 1;
    };
  }, []);
  const run = useCallback(async () => {
    const id = ++ref.current.id;
    setBusy(true);
    setSteps([]);
    const list: Step[] = [];
    for (const [label, fn] of PROBES) {
      const t = performance.now();
      const res = await fn().catch((e) => ({ ok: false, detail: e instanceof Error ? e.message : '未知错误' }));
      if (!ref.current.on || ref.current.id !== id) return;
      list.push({ label, ...res, ms: Math.round(performance.now() - t) });
      setSteps([...list]);
    }
    if (ref.current.on && ref.current.id === id) setBusy(false);
  }, []);
  useEffect(() => {
    if (p.runTrigger > 0 && p.runTrigger !== ref.current.trig) {
      ref.current.trig = p.runTrigger;
      void run();
    }
  }, [p.runTrigger, run]);

  const Icon = busy ? LoaderCircle : ListChecks;
  return (
    <DetailInspector
      size="sm"
      item={p.open ? true : null}
      onClose={p.onClose}
      triggerRef={p.triggerRef}
      title="冒烟检查"
      description="依次探测 live、ready 与 metrics 端点，不改动服务状态。"
      footer={
        <div className="flex justify-end">
          <Button variant="outline" disabled={busy} onClick={() => void run()}>
            <Icon data-icon="inline-start" className={busy ? 'animate-spin' : undefined} aria-hidden="true" />
            重新运行
          </Button>
        </div>
      }
    >
      {() => (
        <div aria-live="polite" aria-relevant="additions text">
          {!steps.length ? (
            busy ? (
              <p className="text-sm text-muted-foreground">正在依次检查…</p>
            ) : (
              idleEmpty(
                <HeartPulse className="size-4" aria-hidden="true" />,
                '就绪检查尚未运行',
                '将在浏览器内依次探测 live、ready 与 metrics 端点，不改动服务状态。',
                undefined,
                'inline',
              )
            )
          ) : (
            <ul>
              {steps.map((s) => (
                <li key={s.label} className="flex flex-wrap items-start gap-3 border-b py-3 text-sm last:border-b-0">
                  <StatusBadge tone={s.ok ? 'success' : 'danger'}>{s.ok ? '通过' : '失败'}</StatusBadge>
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <span className="min-w-0 break-all font-mono text-xs text-fg">{s.label}</span>
                    <span
                      className={`min-w-0 break-words [overflow-wrap:anywhere] ${s.ok ? 'text-muted-foreground' : 'text-danger'}`}
                    >
                      {s.detail}
                    </span>
                  </div>
                  <span className="ml-auto shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                    {F.formatDuration(s.ms)}
                  </span>
                </li>
              ))}
              {busy && (
                <li className="flex items-center gap-2 border-b py-3 text-sm text-muted-foreground">
                  <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
                  下一项检查中…
                </li>
              )}
            </ul>
          )}
        </div>
      )}
    </DetailInspector>
  );
}

export interface HealthSectionProps {
  smokeOpen?: boolean | undefined;
  onSmokeOpenChange?: ((open: boolean) => void) | undefined;
  smokeRunTrigger?: number | undefined;
  smokeButtonRef?: RefObject<HTMLButtonElement | null> | undefined;
}

export function HealthSection(p: HealthSectionProps = {}) {
  const [iOpen, setIOpen] = useState(false);
  const [smokeOpen, setSmokeOpen] = [p.smokeOpen ?? iOpen, p.onSmokeOpenChange ?? setIOpen];
  const live = useQuery(Q.healthLiveQuery);
  const ready = useQuery(Q.healthReadyQuery);
  const metrics = useQuery({ ...Q.healthMetricsQuery, refetchInterval: 10_000 });
  const d = metrics.data ?? null;
  const { queue = null, redis = null, db = null } = d ?? {};
  const qh = judgeQueue(queue);
  const qMsg = `${qh.message}${qh.hint ? ` ${qh.hint}` : ''}`;
  const ms = (bad: boolean, ok = true): State =>
    metrics.isPending ? 'pending' : !d ? 'unknown' : bad ? 'error' : ok && !metrics.isError ? 'ok' : 'warn';
  const liveSt: State = live.isPending
    ? 'pending'
    : live.isError || !live.data.reachable || live.data.httpStatus !== 200
      ? 'error'
      : 'ok';
  const rErr = readyErr(ready);
  const lErr =
    liveSt === 'error'
      ? live.isError
        ? '存活检查请求失败。'
        : (live.data?.error ?? `HTTP ${live.data?.httpStatus ?? '未知'}，进程未返回 200。`)
      : null;

  return (
    <>
      <C.Card size="sm" hover="static" className="min-w-0">
        <C.CardContent>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 sm:gap-0 sm:divide-x sm:divide-line">
            {(
              [
                ['存活检查', '/health/live', liveSt, lErr, 'sm:pr-5'],
                ['就绪检查', '/health/ready', ready.isPending ? 'pending' : rErr ? 'error' : 'ok', rErr, 'sm:pl-5'],
              ] as const
            ).map(([title, path, state, err, cls]) => (
              <div key={path} className={`flex min-w-0 items-start justify-between gap-3 ${cls}`}>
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <div className="flex flex-wrap items-baseline gap-2">
                    <span className="text-sm font-medium text-fg">{title}</span>
                    <code className="break-all font-mono text-xs text-muted-foreground">{path}</code>
                  </div>
                  {err && <p className="break-words text-xs text-danger [overflow-wrap:anywhere]">{err}</p>}
                </div>
                <Pill state={state} />
              </div>
            ))}
          </div>
        </C.CardContent>
      </C.Card>
      {metrics.isError && (
        <RetryNote
          title={d ? '指标刷新失败' : '指标读取失败'}
          desc={d ? '以下保留上次成功读取的指标。' : '指标端点不可达或返回非 200，各区块显示为未知。'}
          onRetry={metrics.refetch}
          disabled={metrics.isFetching}
        />
      )}
      <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2">
        {(
          [
            {
              title: '进程',
              state: ms(false),
              rows:
                d &&
                mkRows(
                  ['运行时长', F.formatUptime(d.process.uptimeSeconds)],
                  ['内存 RSS', F.formatBytes(d.process.memoryRssBytes)],
                  ['Bun', d.process.bunVersion],
                ),
              fallback: null,
              footer: null,
            },
            {
              title: '队列 agent-runs',
              state: ms(qh.condition === 'unavailable', qh.condition === 'ok'),
              rows:
                queue &&
                mkRows(
                  ['等待', String(queue.waiting)],
                  ['运行中', String(queue.active)],
                  ['失败', String(queue.failed)],
                  ['延迟', String(queue.delayed)],
                ),
              fallback: d && <Reason text={qMsg} />,
              footer: queue && qh.condition !== 'ok' && <Reason tone="warn" text={qMsg} />,
            },
            {
              title: '数据库',
              state: ms(!db?.connected),
              rows:
                db &&
                mkRows(
                  ['连接', db.connected ? '正常' : '失败', false],
                  ['Ping', db.pingMs === null ? '未测得' : `${db.pingMs} ms`],
                  ['连接上限', db.maxConnections === null ? '未提供' : String(db.maxConnections)],
                ),
              fallback: d && unknown('指标端点未返回数据库数据。'),
              footer: db && !db.connected && <Reason text="数据库探测失败：检查 DATABASE_URL 与 PostgreSQL 服务。" />,
            },
            {
              title: 'Redis',
              state: ms(!redis),
              rows: redis && mkRows(['Ping', `${redis.pingMs} ms`], ['状态', 'PONG']),
              fallback: d && (
                <Reason text="Ping 失败：检查 REDIS_URL 与 redis 容器；队列、会话和限流都会同时受影响。" />
              ),
              footer: null,
            },
          ] as { title: string; state: State; rows: RecordRow[] | null; fallback: ReactNode; footer: ReactNode }[]
        ).map(({ title, state, rows, fallback, footer }) => (
          <C.Card key={title} size="sm" hover="static" className="min-w-0">
            <C.CardHeader>
              <C.CardTitle>
                <h2 className="text-sm font-medium text-fg">{title}</h2>
              </C.CardTitle>
              <C.CardAction>
                <Pill state={state} />
              </C.CardAction>
            </C.CardHeader>
            <C.CardContent>
              {rows ? (
                <RecordRows rows={rows} />
              ) : metrics.isPending ? (
                <LoadingState rows={2} />
              ) : (
                (fallback ?? unknown())
              )}
            </C.CardContent>
            {footer && <C.CardFooter>{footer}</C.CardFooter>}
          </C.Card>
        ))}
      </div>
      <SmokeSheet
        open={smokeOpen}
        onClose={() => setSmokeOpen(false)}
        runTrigger={p.smokeRunTrigger ?? 0}
        triggerRef={p.smokeButtonRef}
      />
    </>
  );
}
