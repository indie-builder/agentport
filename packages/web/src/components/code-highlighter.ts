import type { HighlighterCore, LanguageRegistration, ThemeRegistration } from 'shiki/core';
import type { CodeHighlighterPlugin, HighlightOptions, HighlightResult, ThemeInput } from 'streamdown';

type LangLoader = () => Promise<{ default: LanguageRegistration | LanguageRegistration[] }>;

const LANG_LOADERS = {
  typescript: () => import('@shikijs/langs/typescript'),
  tsx: () => import('@shikijs/langs/tsx'),
  javascript: () => import('@shikijs/langs/javascript'),
  jsx: () => import('@shikijs/langs/jsx'),
  json: () => import('@shikijs/langs/json'),
  jsonc: () => import('@shikijs/langs/jsonc'),
  shellscript: () => import('@shikijs/langs/shellscript'),
  python: () => import('@shikijs/langs/python'),
  sql: () => import('@shikijs/langs/sql'),
  yaml: () => import('@shikijs/langs/yaml'),
  toml: () => import('@shikijs/langs/toml'),
  html: () => import('@shikijs/langs/html'),
  css: () => import('@shikijs/langs/css'),
  scss: () => import('@shikijs/langs/scss'),
  markdown: () => import('@shikijs/langs/markdown'),
  go: () => import('@shikijs/langs/go'),
  rust: () => import('@shikijs/langs/rust'),
  java: () => import('@shikijs/langs/java'),
  c: () => import('@shikijs/langs/c'),
  cpp: () => import('@shikijs/langs/cpp'),
  csharp: () => import('@shikijs/langs/csharp'),
  php: () => import('@shikijs/langs/php'),
  ruby: () => import('@shikijs/langs/ruby'),
  swift: () => import('@shikijs/langs/swift'),
  kotlin: () => import('@shikijs/langs/kotlin'),
  docker: () => import('@shikijs/langs/docker'),
  diff: () => import('@shikijs/langs/diff'),
  xml: () => import('@shikijs/langs/xml'),
  graphql: () => import('@shikijs/langs/graphql'),
  http: () => import('@shikijs/langs/http'),
  regexp: () => import('@shikijs/langs/regexp'),
  mermaid: () => import('@shikijs/langs/mermaid'),
} satisfies Record<string, LangLoader>;

type SupportedLang = keyof typeof LANG_LOADERS;

const LANG_ALIASES: Record<string, SupportedLang> = {
  ts: 'typescript',
  cts: 'typescript',
  mts: 'typescript',
  js: 'javascript',
  cjs: 'javascript',
  mjs: 'javascript',
  bash: 'shellscript',
  sh: 'shellscript',
  shell: 'shellscript',
  zsh: 'shellscript',
  py: 'python',
  yml: 'yaml',
  md: 'markdown',
  rs: 'rust',
  'c++': 'cpp',
  cs: 'csharp',
  'c#': 'csharp',
  rb: 'ruby',
  kt: 'kotlin',
  kts: 'kotlin',
  dockerfile: 'docker',
  gql: 'graphql',
  regex: 'regexp',
  mmd: 'mermaid',
};

const SUPPORTED_LANGUAGES = [...Object.keys(LANG_LOADERS), ...Object.keys(LANG_ALIASES)];
const MAX_CACHE_ENTRIES = 500;
const MAX_CACHE_COST = 150_000;
const FRAME_BUDGET_MS = 6;
const MAX_JOBS_PER_FRAME = 1;
const SYNC_HIGHLIGHT_CHAR_LIMIT = 600;

let highlighterPromise: Promise<HighlighterCore> | undefined;
let highlighterReady: HighlighterCore | undefined;
const loadedLangs = new Set<SupportedLang>();
const langPromises = new Map<SupportedLang, Promise<void>>();
const loadedThemeNames = new Set<string>();
const resultCache = new Map<string, { cost: number; result: HighlightResult }>();
let totalCacheCost = 0;

const highlightQueue: Array<() => void> = [];
let frameTickScheduled = false;
let frameSyncUsed = false;
const pendingCallbacks = new Map<string, Set<(result: HighlightResult) => void>>();

function flushHighlightQueue(): void {
  frameTickScheduled = false;
  frameSyncUsed = false;

  if (highlightQueue.length === 0) return;

  const start = typeof performance !== 'undefined' ? performance.now() : 0;
  let processed = 0;

  while (highlightQueue.length > 0 && processed < MAX_JOBS_PER_FRAME) {
    const job = highlightQueue.shift();
    if (!job) break;
    job();
    processed += 1;
    if (typeof performance !== 'undefined' && performance.now() - start >= FRAME_BUDGET_MS) {
      break;
    }
  }

  if (processed > 0) markFrameSyncUsed();
  if (highlightQueue.length > 0) scheduleFrameTick();
}

function scheduleFrameTick(): void {
  if (frameTickScheduled || typeof requestAnimationFrame !== 'function') return;
  frameTickScheduled = true;
  requestAnimationFrame(flushHighlightQueue);
}

function markFrameSyncUsed(): void {
  frameSyncUsed = true;
  scheduleFrameTick();
}

function enqueueHighlightJob(job: () => void): void {
  if (typeof requestAnimationFrame !== 'function') {
    job();
    return;
  }
  highlightQueue.push(job);
  scheduleFrameTick();
}

function resolveLanguage(language: string): SupportedLang | undefined {
  const norm = language.trim().toLowerCase();
  if (Object.hasOwn(LANG_LOADERS, norm)) return norm as SupportedLang;
  return Object.hasOwn(LANG_ALIASES, norm) ? LANG_ALIASES[norm] : undefined;
}

function themeNameOf(theme: ThemeInput): string {
  return typeof theme === 'string' ? theme : (theme.name ?? 'custom');
}

function plainTokens(code: string): HighlightResult {
  return {
    bg: 'transparent',
    fg: 'inherit',
    tokens: code.split('\n').map((line) => [
      {
        content: line,
        color: 'inherit',
        bgColor: 'transparent',
        htmlStyle: {},
        offset: 0,
      },
    ]),
  };
}

function measureCost(code: string, result: HighlightResult): number {
  let cost = result.tokens.length + Math.ceil(code.length / 64);
  for (const row of result.tokens) cost += row.length;
  return cost;
}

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
  const cost = measureCost(code, result);
  resultCache.set(key, { cost, result });
  totalCacheCost += cost;
  while ((totalCacheCost > MAX_CACHE_COST || resultCache.size > MAX_CACHE_ENTRIES) && resultCache.size > 1) {
    const oldestKey = resultCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = resultCache.get(oldestKey);
    resultCache.delete(oldestKey);
    if (oldest) totalCacheCost -= oldest.cost;
  }
}

async function ensureHighlighter(themes: [ThemeRegistration, ThemeRegistration]): Promise<HighlighterCore> {
  if (highlighterReady) return highlighterReady;
  if (!highlighterPromise) {
    highlighterPromise = Promise.all([import('shiki/core'), import('shiki/engine/javascript')]).then(
      async ([{ createHighlighterCore }, { createJavaScriptRegexEngine }]) => {
        const hl = await createHighlighterCore({
          themes,
          langs: [],
          engine: createJavaScriptRegexEngine({ forgiving: true }),
        });
        for (const theme of themes) {
          if (theme.name) loadedThemeNames.add(theme.name);
        }
        highlighterReady = hl;
        return hl;
      },
    );
  }
  return highlighterPromise;
}

async function ensureLanguage(
  lang: SupportedLang,
  defaultThemes: [ThemeRegistration, ThemeRegistration],
): Promise<HighlighterCore> {
  const hl = await ensureHighlighter(defaultThemes);
  if (loadedLangs.has(lang)) return hl;
  let pending = langPromises.get(lang);
  if (!pending) {
    pending = LANG_LOADERS[lang]()
      .then((mod) => hl.loadLanguage(mod.default))
      .then(() => {
        loadedLangs.add(lang);
      })
      .finally(() => {
        langPromises.delete(lang);
      });
    langPromises.set(lang, pending);
  }
  await pending;
  return hl;
}

function resolveThemeNames(
  themes: [ThemeInput, ThemeInput],
  defaultThemes: [ThemeRegistration, ThemeRegistration],
): [string, string] {
  const fallbackLight = defaultThemes[0].name ?? 'agentport-grayscale-light';
  const fallbackDark = defaultThemes[1].name ?? 'agentport-grayscale-dark';
  const light = themeNameOf(themes[0]);
  const dark = themeNameOf(themes[1]);
  return [loadedThemeNames.has(light) ? light : fallbackLight, loadedThemeNames.has(dark) ? dark : fallbackDark];
}

function runHighlight(
  hl: HighlighterCore,
  code: string,
  lang: SupportedLang,
  themes: [ThemeInput, ThemeInput],
  defaultThemes: [ThemeRegistration, ThemeRegistration],
): HighlightResult {
  const [light, dark] = resolveThemeNames(themes, defaultThemes);
  return hl.codeToTokens(code, { lang, themes: { light, dark } });
}

/** Create a Streamdown code-highlighter plugin using Shiki JS engine and 32 lazy languages. */
export function createCodeHighlighter(options: {
  themes: [ThemeRegistration, ThemeRegistration];
}): CodeHighlighterPlugin {
  const defaultThemes = options.themes;
  return {
    name: 'shiki',
    type: 'code-highlighter',
    supportsLanguage(language: string) {
      return resolveLanguage(language) !== undefined;
    },
    getSupportedLanguages() {
      return SUPPORTED_LANGUAGES;
    },
    getThemes() {
      return defaultThemes;
    },
    highlight({ code, language, themes, isIncomplete = false }: HighlightOptions, callback) {
      const lang = resolveLanguage(language);
      if (!lang) return plainTokens(code);

      if (isIncomplete) {
        void ensureLanguage(lang, defaultThemes).catch(() => {});
        return plainTokens(code);
      }

      const [light, dark] = [themeNameOf(themes[0]), themeNameOf(themes[1])];
      const cacheKey = `${lang}:${light}:${dark}\n${code}`;
      const cached = getCached(cacheKey);
      if (cached) return cached;

      const existingCallbacks = pendingCallbacks.get(cacheKey);
      if (existingCallbacks && (callback || !highlighterReady || !loadedLangs.has(lang))) {
        if (callback) existingCallbacks.add(callback);
        return plainTokens(code);
      }

      const hasRaf = typeof requestAnimationFrame === 'function';
      if (highlighterReady && loadedLangs.has(lang)) {
        const canRunSync = !callback || !hasRaf || (!frameSyncUsed && code.length <= SYNC_HIGHLIGHT_CHAR_LIMIT);
        if (canRunSync) {
          if (hasRaf && callback) markFrameSyncUsed();
          const result = runHighlight(highlighterReady, code, lang, themes, defaultThemes);
          setCached(cacheKey, code, result);
          return result;
        }
      }

      const callbacks = existingCallbacks ?? new Set<(result: HighlightResult) => void>();
      if (callback) callbacks.add(callback);
      if (!existingCallbacks) pendingCallbacks.set(cacheKey, callbacks);

      const commit = (hl: HighlighterCore) => {
        const cbs = pendingCallbacks.get(cacheKey);
        pendingCallbacks.delete(cacheKey);
        try {
          const hit = getCached(cacheKey);
          const result = hit ?? runHighlight(hl, code, lang, themes, defaultThemes);
          if (!hit) setCached(cacheKey, code, result);
          if (cbs) {
            for (const cb of cbs) cb(result);
          }
        } catch (err) {
          console.error('[CodeHighlighter] Failed to highlight code:', err);
        }
      };

      if (highlighterReady && loadedLangs.has(lang)) {
        const hl = highlighterReady;
        enqueueHighlightJob(() => commit(hl));
        return plainTokens(code);
      }

      void ensureLanguage(lang, defaultThemes)
        .then((hl) => {
          enqueueHighlightJob(() => commit(hl));
        })
        .catch((err) => {
          pendingCallbacks.delete(cacheKey);
          console.error('[CodeHighlighter] Failed to highlight code:', err);
        });

      return plainTokens(code);
    },
  };
}
