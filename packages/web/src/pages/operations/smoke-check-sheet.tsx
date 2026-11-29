import { HeartPulse, ListChecks, LoaderCircle } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import { MappedStatusBadge } from '../../components/list-scaffold.js';
import { EmptyState } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import { api, type HealthProbe, type HealthReady } from '../../lib/api.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
import { formatDuration } from '../../lib/format.js';

interface SmokeStep {
  label: string;
  state: 'ok' | 'error';
  detail: string;
  ms: number;
}

const SMOKE_STATUS_MAP = {
  ok: { label: '通过', tone: 'success' },
  error: { label: '失败', tone: 'danger' },
} as const;

export function readyPassed(probe: HealthProbe<HealthReady>): boolean {
  const body = probe.body;
  return (
    probe.reachable &&
    probe.httpStatus === 200 &&
    body !== null &&
    body.status === 'ok' &&
    body.db === 'ok' &&
    body.redis === 'ok'
  );
}

export function SmokeCheckSheet({
  open,
  onClosed,
  runTrigger,
  finalFocus,
}: {
  open: boolean;
  onClosed: () => void;
  runTrigger: number;
  finalFocus?: () => HTMLElement | null;
}) {
  const dialog = useDialogClose(onClosed, open);
  const [steps, setSteps] = useState<SmokeStep[]>([]);
  const [running, setRunning] = useState(false);
  const runIdRef = useRef(0);
  const mountedRef = useRef(true);
  const lastTriggerRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runIdRef.current += 1;
    };
  }, []);

  const run = useCallback(async (): Promise<void> => {
    const runId = ++runIdRef.current;
    setRunning(true);
    setSteps([]);
    const results: SmokeStep[] = [];
    const record = async (
      label: string,
      check: () => Promise<{ ok: boolean; detail: string }>,
    ): Promise<void> => {
      const started = performance.now();
      let outcome: { ok: boolean; detail: string };
      try {
        outcome = await check();
      } catch (err) {
        outcome = { ok: false, detail: err instanceof Error ? err.message : '未知错误' };
      }
      if (!mountedRef.current || runIdRef.current !== runId) return;
      results.push({
        label,
        state: outcome.ok ? 'ok' : 'error',
        detail: outcome.detail,
        ms: Math.round(performance.now() - started),
      });
      setSteps([...results]);
    };

    await record('GET /health/live', async () => {
      const probe = await api.healthLive();
      if (!probe.reachable) return { ok: false, detail: probe.error ?? '请求失败' };
      return {
        ok: probe.httpStatus === 200,
        detail: `HTTP ${probe.httpStatus} · ${probe.body?.status ?? '无响应体'}`,
      };
    });
    if (!mountedRef.current || runIdRef.current !== runId) return;

    await record('GET /health/ready', async () => {
      const probe = await api.healthReady();
      if (!probe.reachable) return { ok: false, detail: probe.error ?? '请求失败' };
      const body = probe.body;
      return {
        ok: readyPassed(probe),
        detail: body
          ? `HTTP ${probe.httpStatus} · db=${body.db} · redis=${body.redis}`
          : `HTTP ${probe.httpStatus} · 响应体无法解析`,
      };
    });
    if (!mountedRef.current || runIdRef.current !== runId) return;

    await record('GET /health/metrics', async () => {
      const metrics = await api.healthMetrics();
      if (!metrics) return { ok: false, detail: '指标端点不可达或返回非 200' };
      const missing = [
        metrics.db ? null : '数据库',
        metrics.queue ? null : '队列',
        metrics.redis ? null : 'Redis',
      ].filter(Boolean);
      return {
        ok: missing.length === 0,
        detail:
          missing.length === 0
            ? `队列 waiting=${metrics.queue?.waiting ?? 0} · Redis ${metrics.redis?.pingMs ?? 0} ms`
            : `部分指标缺失：${missing.join('、')}`,
      };
    });
    if (!mountedRef.current || runIdRef.current !== runId) return;

    setRunning(false);
  }, []);

  useEffect(() => {
    if (runTrigger > 0 && runTrigger !== lastTriggerRef.current) {
      lastTriggerRef.current = runTrigger;
      void run();
    }
  }, [runTrigger, run]);

  return (
    <InspectorSheet
      size="sm"
      open={dialog.open}
      onOpenChange={(next) => {
        if (!next) dialog.close();
      }}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
      title="冒烟检查"
      description="依次探测 live、ready 与 metrics 端点，不改动服务状态。"
      {...(finalFocus === undefined ? {} : { finalFocus })}
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button variant="outline" disabled={running} onClick={() => void run()}>
            {running ? (
              <LoaderCircle data-icon="inline-start" className="animate-spin" aria-hidden="true" />
            ) : (
              <ListChecks data-icon="inline-start" aria-hidden="true" />
            )}
            重新运行
          </Button>
        </div>
      }
    >
      <div aria-live="polite" aria-relevant="additions text">
        {steps.length === 0 ? (
          running ? (
            <p className="text-sm text-muted-foreground">正在依次检查…</p>
          ) : (
            <EmptyState
              variant="idle"
              scale="inline"
              icon={<HeartPulse className="size-4" aria-hidden="true" />}
              title="就绪检查尚未运行"
              description="将在浏览器内依次探测 live、ready 与 metrics 端点，不改动服务状态。"
            />
          )
        ) : (
          <ul>
            {steps.map((step) => (
              <li
                key={step.label}
                className="flex flex-wrap items-start gap-3 border-b py-3 text-sm last:border-b-0"
              >
                <MappedStatusBadge value={step.state} map={SMOKE_STATUS_MAP} />
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="min-w-0 break-all font-mono text-xs text-fg">{step.label}</span>
                  <span
                    className={
                      step.state === 'ok'
                        ? 'min-w-0 break-words text-muted-foreground [overflow-wrap:anywhere]'
                        : 'min-w-0 break-words text-danger [overflow-wrap:anywhere]'
                    }
                  >
                    {step.detail}
                  </span>
                </div>
                <span className="ml-auto shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                  {formatDuration(step.ms)}
                </span>
              </li>
            ))}
            {running ? (
              <li className="flex items-center gap-2 border-b py-3 text-sm text-muted-foreground">
                <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
                下一项检查中…
              </li>
            ) : null}
          </ul>
        )}
      </div>
    </InspectorSheet>
  );
}
