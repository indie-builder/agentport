import type { HighlighterCore, ThemeRegistration } from 'shiki/core';
import type { CodeHighlighterPlugin, HighlightOptions, HighlightResult, ThemeInput } from 'streamdown';

import {
  type HighlightWorkerRequest,
  type HighlightWorkerResponse,
  LANG_LOADERS,
  resolveLanguage,
  SUPPORTED_LANGUAGES,
  type SupportedLang,
  themeNameOf,
} from './code-highlighter-langs.js';

export interface CodeHighlighterWorkerLike {
  postMessage(message: HighlightWorkerRequest): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'error', listener: (event: unknown) => void): void;
  terminate(): void;
}

const MAX_CACHE_ENTRIES = 64;
const MAX_CACHE_COST = 20_000;
const IDLE_DISPOSE_MS = 60_000;
const DEFAULT_WORKER_TIMEOUT_MS = 5_000;

let highlighterPromise: Promise<HighlighterCore> | undefined;
let highlighterReady: HighlighterCore | undefined;
let idleDisposeTimer: ReturnType<typeof setTimeout> | undefined;
const loadedLangs = new Set<SupportedLang>();
const langPromises = new Map<SupportedLang, Promise<void>>();
const loadedThemeNames = new Set<string>();
const resultCache = new Map<string, { cost: number; result: HighlightResult }>();
let totalCacheCost = 0;

let activeWorker: CodeHighlighterWorkerLike | undefined;
let workerDisabled = false;
let nextWorkerReqId = 1;
const workerPending = new Map<
  number,
  { cacheKey: string; timer: ReturnType<typeof setTimeout>; fallback: () => void }
>();

const highlightQueue: Array<() => void> = [];
let frameTickScheduled = false;
let frameSyncUsed = false;
const pendingCallbacks = new Map<string, Set<(result: HighlightResult) => void>>();

function terminateWorker(): void {
  if (activeWorker) {
    activeWorker.terminate();
    activeWorker = undefined;
  }
  for (const job of workerPending.values()) clearTimeout(job.timer);
  workerPending.clear();
}

export function disposeCodeHighlighter(): void {
  if (idleDisposeTimer !== undefined) {
    clearTimeout(idleDisposeTimer);
    idleDisposeTimer = undefined;
  }
  terminateWorker();
  workerDisabled = false;
  pendingCallbacks.clear();
  highlightQueue.length = 0;
  highlighterReady?.dispose();
  highlighterReady = undefined;
  highlighterPromise = undefined;
  loadedLangs.clear();
  loadedThemeNames.clear();
  resultCache.clear();
  totalCacheCost = 0;
}

function touchIdleDispose(): void {
  if (idleDisposeTimer !== undefined) clearTimeout(idleDisposeTimer);
  idleDisposeTimer = setTimeout(() => {
    idleDisposeTimer = undefined;
    if (highlightQueue.length > 0 || pendingCallbacks.size > 0 || langPromises.size > 0 || workerPending.size > 0) {
      touchIdleDispose();
      return;
    }
    disposeCodeHighlighter();
  }, IDLE_DISPOSE_MS);
}

const scheduleFrameTick = () => {
  if (frameTickScheduled || typeof requestAnimationFrame !== 'function') return;
  frameTickScheduled = true;
  requestAnimationFrame(() => {
    frameTickScheduled = false;
    frameSyncUsed = false;
    const job = highlightQueue.shift();
    if (!job) return;
    job();
    frameSyncUsed = true;
    if (highlightQueue.length > 0) scheduleFrameTick();
  });
};

const enqueueJob = (job: () => void) => {
  if (typeof requestAnimationFrame !== 'function') return job();
  highlightQueue.push(job);
  scheduleFrameTick();
};

const plainTokens = (code: string): HighlightResult => ({
  bg: 'transparent',
  fg: 'inherit',
  tokens: code
    .split('\n')
    .map((content) => [{ content, color: 'inherit', bgColor: 'transparent', htmlStyle: {}, offset: 0 }]),
});

function getCached(key: string): HighlightResult | undefined {
  const entry = resultCache.get(key);
  if (!entry) return undefined;
  resultCache.delete(key);
  resultCache.set(key, entry);
  return entry.result;
}

function setCached(key: string, code: string, result: HighlightResult): void {
  const existing = resultCache.get(key);
  if (existing) {
    resultCache.delete(key);
    totalCacheCost -= existing.cost;
  }
  let cost = result.tokens.length + Math.ceil(code.length / 64);
  for (const row of result.tokens) cost += row.length;
  resultCache.set(key, { cost, result });
  totalCacheCost += cost;
  while ((totalCacheCost > MAX_CACHE_COST || resultCache.size > MAX_CACHE_ENTRIES) && resultCache.size > 1) {
    const oldestKey = resultCache.keys().next().value;
    if (oldestKey === undefined) break;
    totalCacheCost -= resultCache.get(oldestKey)?.cost ?? 0;
    resultCache.delete(oldestKey);
  }
}

async function ensureLanguage(lang: SupportedLang, lightTheme: ThemeRegistration): Promise<HighlighterCore> {
  if (!highlighterReady) {
    highlighterPromise ??= Promise.all([import('shiki/core'), import('shiki/engine/javascript')]).then(
      async ([{ createHighlighterCore }, { createJavaScriptRegexEngine }]) => {
        const hl = await createHighlighterCore({
          themes: [lightTheme],
          langs: [],
          engine: createJavaScriptRegexEngine({ forgiving: true }),
        });
        if (lightTheme.name) loadedThemeNames.add(lightTheme.name);
        highlighterReady = hl;
        return hl;
      },
    );
  }
  const hl = highlighterReady ?? (await highlighterPromise);
  if (!hl) throw new Error('Highlighter init failed');
  if (loadedLangs.has(lang)) return hl;
  let pending = langPromises.get(lang);
  if (!pending) {
    pending = LANG_LOADERS[lang]()
      .then((mod) => hl.loadLanguage(mod.default))
      .then(() => void loadedLangs.add(lang))
      .finally(() => void langPromises.delete(lang));
    langPromises.set(lang, pending);
  }
  await pending;
  return hl;
}

function runHighlight(
  hl: HighlighterCore,
  code: string,
  lang: SupportedLang,
  themes: [ThemeInput, ThemeInput],
  defaults: [ThemeRegistration, ThemeRegistration],
): HighlightResult {
  const light = themeNameOf(themes[0]);
  return hl.codeToTokens(code, {
    lang,
    theme: loadedThemeNames.has(light) ? light : (defaults[0].name ?? 'agentport-grayscale-light'),
  });
}

function isHighlightResult(v: unknown): v is HighlightResult {
  return typeof v === 'object' && v !== null && 'tokens' in v && Array.isArray((v as { tokens: unknown }).tokens);
}

function parseWorkerResponse(data: unknown): HighlightWorkerResponse | null {
  if (typeof data !== 'object' || data === null) return null;
  const r = data as Record<string, unknown>;
  if (typeof r.id !== 'number' || typeof r.ok !== 'boolean') return null;
  if (r.ok && isHighlightResult(r.result)) return { id: r.id, ok: true, result: r.result };
  if (!r.ok && typeof r.error === 'string') return { id: r.id, ok: false, error: r.error };
  return null;
}

function failAllWorkerJobs(): void {
  const jobs = [...workerPending.values()];
  terminateWorker();
  workerDisabled = true;
  for (const job of jobs) job.fallback();
}

function getOrCreateWorker(createWorker?: () => CodeHighlighterWorkerLike): CodeHighlighterWorkerLike | null {
  if (workerDisabled) return null;
  if (activeWorker) return activeWorker;
  const browserWorkerAvailable = typeof window !== 'undefined' && typeof Worker === 'function';
  if (!createWorker && !browserWorkerAvailable) return null;
  try {
    const worker: CodeHighlighterWorkerLike = createWorker
      ? createWorker()
      : new Worker(new URL('./code-highlighter.worker.ts', import.meta.url), { type: 'module' });
    worker.addEventListener('message', (event) => {
      const msg = parseWorkerResponse(event.data);
      if (!msg) return;
      const pending = workerPending.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      workerPending.delete(msg.id);
      if (!msg.ok) {
        pending.fallback();
        return;
      }
      const cbs = pendingCallbacks.get(pending.cacheKey);
      pendingCallbacks.delete(pending.cacheKey);
      const codePart = pending.cacheKey.slice(pending.cacheKey.indexOf('\n') + 1);
      setCached(pending.cacheKey, codePart, msg.result);
      touchIdleDispose();
      if (cbs) for (const cb of cbs) cb(msg.result);
    });
    worker.addEventListener('error', () => {
      failAllWorkerJobs();
    });
    activeWorker = worker;
    return worker;
  } catch {
    workerDisabled = true;
    return null;
  }
}

export function createCodeHighlighter(options: {
  themes: [ThemeRegistration, ThemeRegistration];
  createWorker?: () => CodeHighlighterWorkerLike;
  workerTimeoutMs?: number;
}): CodeHighlighterPlugin {
  const defaultThemes = options.themes;
  const workerTimeoutMs = options.workerTimeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS;
  return {
    name: 'shiki',
    type: 'code-highlighter',
    supportsLanguage: (l) => resolveLanguage(l) !== undefined,
    getSupportedLanguages: () => SUPPORTED_LANGUAGES,
    getThemes: () => defaultThemes,
    highlight({ code, language, themes, isIncomplete = false }: HighlightOptions, callback) {
      touchIdleDispose();
      const lang = resolveLanguage(language);
      if (!lang) return plainTokens(code);

      const worker = getOrCreateWorker(options.createWorker);
      if (isIncomplete) {
        if (worker) {
          worker.postMessage({ type: 'preload', lang, defaultTheme: defaultThemes[0] });
        } else {
          void ensureLanguage(lang, defaultThemes[0]).catch(() => {});
        }
        return plainTokens(code);
      }

      const cacheKey = `${lang}:${themeNameOf(themes[0])}\n${code}`;
      const cached = getCached(cacheKey);
      if (cached) return cached;

      const existing = pendingCallbacks.get(cacheKey);
      if (existing && (callback || worker !== null || !highlighterReady || !loadedLangs.has(lang))) {
        if (callback) existing.add(callback);
        return plainTokens(code);
      }

      const runOnMainThread = () => {
        const commit = (hl: HighlighterCore) => {
          const cbs = pendingCallbacks.get(cacheKey);
          pendingCallbacks.delete(cacheKey);
          try {
            const hit = getCached(cacheKey);
            const result = hit ?? runHighlight(hl, code, lang, themes, defaultThemes);
            if (!hit) setCached(cacheKey, code, result);
            touchIdleDispose();
            if (cbs) for (const cb of cbs) cb(result);
          } catch (err) {
            console.error('[CodeHighlighter] Failed to highlight code:', err);
          }
        };
        if (highlighterReady && loadedLangs.has(lang)) {
          const hl = highlighterReady;
          enqueueJob(() => commit(hl));
        } else {
          void ensureLanguage(lang, defaultThemes[0])
            .then((hl) => enqueueJob(() => commit(hl)))
            .catch((err) => {
              pendingCallbacks.delete(cacheKey);
              console.error('[CodeHighlighter] Failed to highlight code:', err);
            });
        }
      };

      if (worker) {
        const callbacks = existing ?? new Set<(result: HighlightResult) => void>();
        if (callback) callbacks.add(callback);
        if (!existing) pendingCallbacks.set(cacheKey, callbacks);
        const reqId = nextWorkerReqId++;
        const timer = setTimeout(() => {
          const entry = workerPending.get(reqId);
          if (!entry) return;
          workerPending.delete(reqId);
          entry.fallback();
        }, workerTimeoutMs);
        workerPending.set(reqId, { cacheKey, timer, fallback: runOnMainThread });
        try {
          worker.postMessage({
            type: 'highlight',
            id: reqId,
            code,
            lang,
            themeName: themeNameOf(themes[0]),
            defaultTheme: defaultThemes[0],
          });
        } catch {
          failAllWorkerJobs();
        }
        return plainTokens(code);
      }

      const hasRaf = typeof requestAnimationFrame === 'function';
      if (
        highlighterReady &&
        loadedLangs.has(lang) &&
        (!callback || !hasRaf || (!frameSyncUsed && code.length <= 600))
      ) {
        if (hasRaf && callback) {
          frameSyncUsed = true;
          scheduleFrameTick();
        }
        const result = runHighlight(highlighterReady, code, lang, themes, defaultThemes);
        setCached(cacheKey, code, result);
        return result;
      }

      const callbacks = existing ?? new Set<(result: HighlightResult) => void>();
      if (callback) callbacks.add(callback);
      if (!existing) pendingCallbacks.set(cacheKey, callbacks);
      runOnMainThread();
      return plainTokens(code);
    },
  };
}
