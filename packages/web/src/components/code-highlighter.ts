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

const MAX_CACHE_ENTRIES = 64;
const MAX_CACHE_COST = 20_000;
const IDLE_DISPOSE_MS = 60_000;

let highlighterPromise: Promise<HighlighterCore> | undefined;
let highlighterReady: HighlighterCore | undefined;
let idleDisposeTimer: ReturnType<typeof setTimeout> | undefined;
const loadedLangs = new Set<SupportedLang>();
const langPromises = new Map<SupportedLang, Promise<void>>();
const loadedThemeNames = new Set<string>();
const resultCache = new Map<string, { cost: number; result: HighlightResult }>();
let totalCacheCost = 0;

export function disposeCodeHighlighter(): void {
  if (idleDisposeTimer !== undefined) {
    clearTimeout(idleDisposeTimer);
    idleDisposeTimer = undefined;
  }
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
    if (highlightQueue.length > 0 || pendingCallbacks.size > 0 || langPromises.size > 0) {
      touchIdleDispose();
      return;
    }
    disposeCodeHighlighter();
  }, IDLE_DISPOSE_MS);
}

const highlightQueue: Array<() => void> = [];
let frameTickScheduled = false;
let frameSyncUsed = false;
const pendingCallbacks = new Map<string, Set<(result: HighlightResult) => void>>();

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

const resolveLanguage = (language: string): SupportedLang | undefined => {
  const norm = language.trim().toLowerCase();
  return Object.hasOwn(LANG_LOADERS, norm)
    ? (norm as SupportedLang)
    : Object.hasOwn(LANG_ALIASES, norm)
      ? LANG_ALIASES[norm]
      : undefined;
};
const themeNameOf = (theme: ThemeInput): string => (typeof theme === 'string' ? theme : (theme.name ?? 'custom'));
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

export function createCodeHighlighter(options: {
  themes: [ThemeRegistration, ThemeRegistration];
}): CodeHighlighterPlugin {
  const defaultThemes = options.themes;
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
      if (isIncomplete) {
        void ensureLanguage(lang, defaultThemes[0]).catch(() => {});
        return plainTokens(code);
      }
      const cacheKey = `${lang}:${themeNameOf(themes[0])}\n${code}`;
      const cached = getCached(cacheKey);
      if (cached) return cached;
      const existing = pendingCallbacks.get(cacheKey);
      if (existing && (callback || !highlighterReady || !loadedLangs.has(lang))) {
        if (callback) existing.add(callback);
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
      return plainTokens(code);
    },
  };
}
