import { useQuery } from '@tanstack/react-query';
import { CircleAlert, CircleCheck, CircleDashed, CircleX, LoaderCircle } from 'lucide-react';
import { type ReactNode, type RefObject, useState } from 'react';
import { PageNote } from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
import { EmptyState, LoadingState } from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import {
  Card,
  CardAction,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from '../../components/ui/card.js';
import type { HealthProbe, HealthReady } from '../../lib/api.js';
import { formatBytes, formatUptime } from '../../lib/format.js';
import { judgeQueue } from '../../lib/health.js';
import { healthLiveQuery, healthMetricsQuery, healthReadyQuery } from '../../lib/queries.js';
import { readyPassed, SmokeCheckSheet } from './smoke-check-sheet.js';

type CheckState = 'pending' | 'ok' | 'warn' | 'unknown' | 'error';

const stateConfig: Record<
  CheckState,
  { label: string; tone: 'default' | 'success' | 'warn' | 'danger'; Icon: typeof CircleCheck }
> = {
  pending: { label: '检查中', tone: 'default', Icon: LoaderCircle },
  ok: { label: '正常', tone: 'success', Icon: CircleCheck },
  warn: { label: '注意', tone: 'warn', Icon: CircleAlert },
  unknown: { label: '未知', tone: 'danger', Icon: CircleX },
  error: { label: '不可用', tone: 'danger', Icon: CircleX },
};

function StatusPill({ state }: { state: CheckState }) {
  const { label, tone, Icon } = stateConfig[state];
  return (
    <StatusBadge tone={tone}>
      <Icon className={state === 'pending' ? 'size-3 animate-spin' : 'size-3'} aria-hidden="true" />
      {label}
    </StatusBadge>
  );
}

function Reason({ tone = 'danger', children }: { tone?: 'warn' | 'danger'; children: ReactNode }) {
  const Icon = tone === 'warn' ? CircleAlert : CircleX;
  return (
    <div
      className={`flex items-start gap-1.5 text-sm ${
        tone === 'warn' ? 'text-warning' : 'text-danger'
      }`}
    >
      <Icon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <span className="min-w-0 break-words [overflow-wrap:anywhere]">{children}</span>
    </div>
  );
}

function Unknown({ description }: { description?: string }) {
  return (
    <EmptyState
      variant="idle"
      scale="inline"
      icon={<CircleDashed className="size-4" aria-hidden="true" />}
      title="暂未采集到指标"
      description={description}
    />
  );
}

function readyReason(ready: {
  isPending: boolean;
  isError: boolean;
  data: HealthProbe<HealthReady> | undefined;
}): string | null {
  if (ready.isPending) return null;
  if (ready.isError || !ready.data) return '就绪检查请求失败。';
  const probe = ready.data;
  if (!probe.reachable) return probe.error ?? '就绪检查端点不可达。';
  if (readyPassed(probe)) return null;
  const body = probe.body;
  if (body && (body.db === 'error' || body.redis === 'error')) {
    const failed = [body.db === 'error' ? '数据库' : null, body.redis === 'error' ? 'Redis' : null]
      .filter(Boolean)
      .join('、');
    return `就绪检查返回 HTTP ${probe.httpStatus ?? '未知'}：${failed} 不可用。`;
  }
  return `就绪检查返回 HTTP ${probe.httpStatus ?? '未知'}，响应体无法解析。`;
}

export interface HealthSectionProps {
  smokeOpen?: boolean | undefined;
  onSmokeOpenChange?: ((open: boolean) => void) | undefined;
  smokeRunTrigger?: number | undefined;
  smokeButtonRef?: RefObject<HTMLButtonElement | null> | undefined;
}

export function HealthSection({
  smokeOpen: controlledSmokeOpen,
  onSmokeOpenChange,
  smokeRunTrigger = 0,
  smokeButtonRef,
}: HealthSectionProps = {}) {
  const [internalSmokeOpen, setInternalSmokeOpen] = useState(false);
  const smokeOpen = controlledSmokeOpen ?? internalSmokeOpen;
  const setSmokeOpen = onSmokeOpenChange ?? setInternalSmokeOpen;

  const live = useQuery(healthLiveQuery);
  const ready = useQuery(healthReadyQuery);
  const metrics = useQuery({ ...healthMetricsQuery, refetchInterval: 10_000 });

  const data = metrics.data ?? null;
  const queue = data?.queue ?? null;
  const queueHealth = judgeQueue(queue);
  const redis = data?.redis ?? null;
  const db = data?.db ?? null;

  const metricState = (healthy: boolean): CheckState =>
    metrics.isPending
      ? 'pending'
      : !data
        ? 'unknown'
        : !healthy
          ? 'error'
          : metrics.isError
            ? 'warn'
            : 'ok';

  const liveState: CheckState = live.isPending
    ? 'pending'
    : live.isError || !live.data.reachable || live.data.httpStatus !== 200
      ? 'error'
      : 'ok';
  const readyProblem = readyReason(ready);
  const readyState: CheckState = ready.isPending
    ? 'pending'
    : readyProblem === null
      ? 'ok'
      : 'error';
  const queueState: CheckState = metrics.isPending
    ? 'pending'
    : !data
      ? 'unknown'
      : queueHealth.condition === 'unavailable'
        ? 'error'
        : queueHealth.condition === 'ok' && !metrics.isError
          ? 'ok'
          : 'warn';

  const cards: Array<{
    title: string;
    state: CheckState;
    body: ReactNode;
    footer?: ReactNode;
  }> = [
    {
      title: '进程',
      state: metricState(true),
      body: data ? (
        <RecordRows
          rows={[
            { label: '运行时长', value: formatUptime(data.process.uptimeSeconds), mono: true },
            { label: '内存 RSS', value: formatBytes(data.process.memoryRssBytes), mono: true },
            { label: 'Bun', value: data.process.bunVersion, mono: true },
          ]}
        />
      ) : metrics.isPending ? (
        <LoadingState rows={2} />
      ) : (
        <Unknown />
      ),
    },
    {
      title: '队列 agent-runs',
      state: queueState,
      body: queue ? (
        <RecordRows
          rows={[
            { label: '等待', value: String(queue.waiting), mono: true },
            { label: '运行中', value: String(queue.active), mono: true },
            { label: '失败', value: String(queue.failed), mono: true },
            { label: '延迟', value: String(queue.delayed), mono: true },
          ]}
        />
      ) : metrics.isPending ? (
        <LoadingState rows={2} />
      ) : data ? (
        <Reason>
          {queueHealth.message}
          {queueHealth.hint ? ` ${queueHealth.hint}` : ''}
        </Reason>
      ) : (
        <Unknown />
      ),
      footer:
        queue && queueHealth.condition !== 'ok' ? (
          <Reason tone="warn">
            {queueHealth.message}
            {queueHealth.hint ? ` ${queueHealth.hint}` : ''}
          </Reason>
        ) : undefined,
    },
    {
      title: '数据库',
      state: metricState(Boolean(db?.connected)),
      body: db ? (
        <RecordRows
          rows={[
            { label: '连接', value: db.connected ? '正常' : '失败' },
            {
              label: 'Ping',
              value: db.pingMs === null ? '未测得' : `${db.pingMs} ms`,
              mono: true,
            },
            {
              label: '连接上限',
              value: db.maxConnections === null ? '未提供' : String(db.maxConnections),
              mono: true,
            },
          ]}
        />
      ) : metrics.isPending ? (
        <LoadingState rows={2} />
      ) : data ? (
        <Unknown description="指标端点未返回数据库数据。" />
      ) : (
        <Unknown />
      ),
      footer:
        db && !db.connected ? (
          <Reason>数据库探测失败：检查 DATABASE_URL 与 PostgreSQL 服务。</Reason>
        ) : undefined,
    },
    {
      title: 'Redis',
      state: metricState(Boolean(redis)),
      body: redis ? (
        <RecordRows
          rows={[
            { label: 'Ping', value: `${redis.pingMs} ms`, mono: true },
            { label: '状态', value: 'PONG', mono: true },
          ]}
        />
      ) : metrics.isPending ? (
        <LoadingState rows={2} />
      ) : data ? (
        <Reason>Ping 失败：检查 REDIS_URL 与 redis 容器；队列、会话和限流都会同时受影响。</Reason>
      ) : (
        <Unknown />
      ),
    },
  ];

  return (
    <>
      <Card size="sm" hover="static" className="min-w-0">
        <CardContent>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 sm:gap-0 sm:divide-x sm:divide-line">
            <div className="flex min-w-0 items-start justify-between gap-3 sm:pr-5">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <div className="flex flex-wrap items-baseline gap-2">
                  <span className="text-sm font-medium text-fg">存活检查</span>
                  <code className="break-all font-mono text-xs text-muted-foreground">
                    /health/live
                  </code>
                </div>
                {liveState === 'error' ? (
                  <p className="break-words text-xs text-danger [overflow-wrap:anywhere]">
                    {live.isError
                      ? '存活检查请求失败。'
                      : (live.data?.error ??
                        `HTTP ${live.data?.httpStatus ?? '未知'}，进程未返回 200。`)}
                  </p>
                ) : null}
              </div>
              <StatusPill state={liveState} />
            </div>

            <div className="flex min-w-0 items-start justify-between gap-3 sm:pl-5">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <div className="flex flex-wrap items-baseline gap-2">
                  <span className="text-sm font-medium text-fg">就绪检查</span>
                  <code className="break-all font-mono text-xs text-muted-foreground">
                    /health/ready
                  </code>
                </div>
                {readyProblem ? (
                  <p className="break-words text-xs text-danger [overflow-wrap:anywhere]">
                    {readyProblem}
                  </p>
                ) : null}
              </div>
              <StatusPill state={readyState} />
            </div>
          </div>
        </CardContent>
      </Card>

      {metrics.isError ? (
        <PageNote
          tone="danger"
          title={data ? '指标刷新失败' : '指标读取失败'}
          description={
            data ? '以下保留上次成功读取的指标。' : '指标端点不可达或返回非 200，各区块显示为未知。'
          }
          action={
            <Button
              variant="outline"
              size="sm"
              disabled={metrics.isFetching}
              onClick={() => void metrics.refetch()}
            >
              重试
            </Button>
          }
        />
      ) : null}

      <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2">
        {cards.map((card) => (
          <Card key={card.title} size="sm" hover="static" className="min-w-0">
            <CardHeader>
              <CardTitle>
                <h2 className="text-sm font-medium text-fg">{card.title}</h2>
              </CardTitle>
              <CardAction>
                <StatusPill state={card.state} />
              </CardAction>
            </CardHeader>
            <CardContent>{card.body}</CardContent>
            {card.footer ? <CardFooter>{card.footer}</CardFooter> : null}
          </Card>
        ))}
      </div>

      {smokeOpen ? (
        <SmokeCheckSheet
          open={smokeOpen}
          onClosed={() => setSmokeOpen(false)}
          runTrigger={smokeRunTrigger}
          {...(smokeButtonRef
            ? {
                finalFocus: () =>
                  smokeButtonRef.current?.isConnected ? smokeButtonRef.current : null,
              }
            : {})}
        />
      ) : null}
    </>
  );
}
