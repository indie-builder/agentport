import type { Logger } from '@agentport/core/logger';
import * as S from '@agentport/shared';

import { dockerClientEnv } from '../config.js';
import {
  inspectDockerContainerRunningViaSocket,
  resolveDockerSocketPath,
  startDockerContainerViaSocket,
  stopDockerContainerViaSocket,
} from '../sandbox/docker-socket.js';

const DEFAULT_READY_TIMEOUT_MS = 60_000;
const DEFAULT_READY_POLL_MS = 500;
const DEFAULT_STOP_GRACE_SEC = 10;
const DOCKER_API_TIMEOUT_MS = 10_000;
const HEALTH_REQ_TIMEOUT_MS = 3_000;

export interface OnDemandContainerOptions {
  enabled: boolean;
  containerName: string;
  idleStopMs: number;
  healthUrl?: string | undefined;
  healthHeaders?: Record<string, string> | undefined;
  readyTimeoutMs?: number;
  readyPollMs?: number;
  stopGraceSec?: number;
  socketPath?: string | null | undefined;
  logger?: Logger | undefined;
  inspectRunning?: (name: string, signal?: AbortSignal) => Promise<boolean>;
  startContainer?: (name: string, signal?: AbortSignal) => Promise<void>;
  stopContainer?: (name: string, graceSec: number) => Promise<void>;
  checkHealth?: (signal?: AbortSignal) => Promise<boolean>;
}

const abortErr = (msg: string) => Object.assign(new Error(msg), { name: 'AbortError' });

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortErr('on-demand container wait aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortErr('on-demand container wait aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export class OnDemandContainerController {
  private readonly socketPath: string | null;
  private readonly readyTimeoutMs: number;
  private readonly readyPollMs: number;
  private readonly stopGraceSec: number;
  private readonly closeAc = new AbortController();
  private activeCount = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private starting: Promise<void> | null = null;
  private stopping: Promise<void> | null = null;
  private closed = false;
  private warnedNoSocket = false;

  constructor(private readonly opts: OnDemandContainerOptions) {
    this.readyTimeoutMs = opts.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.readyPollMs = opts.readyPollMs ?? DEFAULT_READY_POLL_MS;
    this.stopGraceSec = opts.stopGraceSec ?? DEFAULT_STOP_GRACE_SEC;
    this.socketPath =
      opts.socketPath !== undefined
        ? opts.socketPath
        : opts.inspectRunning || opts.startContainer || opts.stopContainer
          ? null
          : resolveDockerSocketPath(dockerClientEnv());
  }

  get enabled(): boolean {
    return this.opts.enabled;
  }

  get activeRefs(): number {
    return this.activeCount;
  }

  get hasIdleTimer(): boolean {
    return this.idleTimer !== null;
  }

  async withContainer<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!this.opts.enabled) return fn();
    if (this.closed) throw new Error(`on-demand container controller closed (${this.opts.containerName})`);
    if (signal?.aborted) throw abortErr(`on-demand container ${this.opts.containerName} aborted`);

    this.clearIdleTimer();
    this.activeCount += 1;
    try {
      await raceAbort(this.ensureStarted(), signal);
      if (signal?.aborted) throw abortErr(`on-demand container ${this.opts.containerName} aborted`);
      return await fn();
    } finally {
      this.activeCount = Math.max(0, this.activeCount - 1);
      if (this.activeCount === 0 && !this.closed) this.scheduleIdleStop();
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.clearIdleTimer();
    this.closeAc.abort();
    await this.stopping?.catch(() => undefined);
  }

  private clearIdleTimer(): void {
    if (!this.idleTimer) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private scheduleIdleStop(): void {
    this.clearIdleTimer();
    if (this.closed || this.activeCount > 0) return;
    const timer = setTimeout(() => {
      if (this.idleTimer === timer) this.idleTimer = null;
      void this.triggerIdleStop();
    }, this.opts.idleStopMs);
    timer.unref();
    this.idleTimer = timer;
  }

  private async triggerIdleStop(): Promise<void> {
    if (this.closed || this.activeCount > 0) return;
    if (this.starting) {
      await this.starting.catch(() => undefined);
      if (this.closed || this.activeCount > 0) return;
    }
    if (this.stopping) return;
    if (!this.opts.stopContainer && !this.socketPath) return;
    const p = (async () => {
      try {
        await this.doStop();
        this.opts.logger?.info(
          { container: this.opts.containerName, idleStopMs: this.opts.idleStopMs },
          'on-demand container stopped after idle timeout',
        );
      } catch (err) {
        this.opts.logger?.warn({ err, container: this.opts.containerName }, 'on-demand container idle stop failed');
      }
    })().finally(() => {
      if (this.stopping === p) this.stopping = null;
    });
    this.stopping = p;
    await p;
  }

  private ensureStarted(): Promise<void> {
    if (this.starting) return this.starting;
    const p = (async () => {
      if (this.stopping) await this.stopping.catch(() => undefined);
      if (this.closed) throw new Error(`on-demand container controller closed (${this.opts.containerName})`);
      if (!this.opts.inspectRunning && !this.opts.startContainer && !this.socketPath) {
        if (!this.warnedNoSocket) {
          this.warnedNoSocket = true;
          this.opts.logger?.warn(
            { container: this.opts.containerName },
            'docker socket unavailable; skipping on-demand container start',
          );
        }
        return;
      }
      const running = await this.doInspectRunning(this.closeAc.signal);
      if (running) return;
      this.opts.logger?.info({ container: this.opts.containerName }, 'starting on-demand container');
      await this.doStart(this.closeAc.signal);
      await this.waitHealthy(this.closeAc.signal);
    })().finally(() => {
      if (this.starting === p) this.starting = null;
    });
    this.starting = p;
    return p;
  }

  private async doInspectRunning(signal: AbortSignal): Promise<boolean> {
    if (this.opts.inspectRunning) return this.opts.inspectRunning(this.opts.containerName, signal);
    if (!this.socketPath) return true;
    const res = await inspectDockerContainerRunningViaSocket(
      this.socketPath,
      this.opts.containerName,
      DOCKER_API_TIMEOUT_MS,
      signal,
    );
    if (res.ok) return res.running;
    throw new Error(`docker inspect ${this.opts.containerName} failed: ${res.error}`);
  }

  private async doStart(signal: AbortSignal): Promise<void> {
    if (this.opts.startContainer) return this.opts.startContainer(this.opts.containerName, signal);
    if (!this.socketPath) return;
    const res = await startDockerContainerViaSocket(
      this.socketPath,
      this.opts.containerName,
      DOCKER_API_TIMEOUT_MS,
      signal,
    );
    if (!res.ok) throw new Error(`docker start ${this.opts.containerName} failed: ${res.error}`);
  }

  private async doStop(): Promise<void> {
    if (this.opts.stopContainer) return this.opts.stopContainer(this.opts.containerName, this.stopGraceSec);
    if (!this.socketPath) return;
    const res = await stopDockerContainerViaSocket(
      this.socketPath,
      this.opts.containerName,
      this.stopGraceSec,
      DOCKER_API_TIMEOUT_MS + this.stopGraceSec * 1_000,
    );
    if (!res.ok && !res.missing) throw new Error(`docker stop ${this.opts.containerName} failed: ${res.error}`);
  }

  private async waitHealthy(signal: AbortSignal): Promise<void> {
    if (!this.opts.checkHealth && !this.opts.healthUrl) return;
    const deadline = Date.now() + this.readyTimeoutMs;
    while (!signal.aborted) {
      const ok = await this.probeHealth(signal);
      if (ok) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          `on-demand container ${this.opts.containerName} failed health check within ${this.readyTimeoutMs}ms`,
        );
      }
      await S.sleepAborted(Math.min(this.readyPollMs, remaining), signal);
    }
    throw abortErr(`on-demand container ${this.opts.containerName} health wait aborted`);
  }

  private async probeHealth(signal: AbortSignal): Promise<boolean> {
    if (this.opts.checkHealth) {
      try {
        return await this.opts.checkHealth(signal);
      } catch {
        return false;
      }
    }
    if (!this.opts.healthUrl) return true;
    try {
      const res = await fetch(this.opts.healthUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.any([signal, AbortSignal.timeout(HEALTH_REQ_TIMEOUT_MS)]),
        ...(this.opts.healthHeaders ? { headers: this.opts.healthHeaders } : {}),
      });
      await res.body?.cancel().catch(() => undefined);
      return res.ok;
    } catch {
      return false;
    }
  }
}
