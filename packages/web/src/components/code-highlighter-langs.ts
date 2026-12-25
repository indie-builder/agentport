import type { HighlighterCore, LanguageRegistration, ThemeRegistration } from 'shiki/core';
import type { HighlightResult, ThemeInput } from 'streamdown';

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

export type SupportedLang = keyof typeof LANG_LOADERS;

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

export const SUPPORTED_LANGUAGES = [...Object.keys(LANG_LOADERS), ...Object.keys(LANG_ALIASES)];

export const resolveLanguage = (language: string): SupportedLang | undefined => {
  const norm = language.trim().toLowerCase();
  return Object.hasOwn(LANG_LOADERS, norm)
    ? (norm as SupportedLang)
    : Object.hasOwn(LANG_ALIASES, norm)
      ? LANG_ALIASES[norm]
      : undefined;
};

export const themeNameOf = (theme: ThemeInput): string =>
  typeof theme === 'string' ? theme : (theme.name ?? 'custom');

export type HighlightWorkerRequest =
  | { type: 'preload'; lang: SupportedLang; defaultTheme: ThemeRegistration }
  | {
      type: 'highlight';
      id: number;
      code: string;
      lang: SupportedLang;
      themeName: string;
      defaultTheme: ThemeRegistration;
    };

export type HighlightWorkerResponse =
  { id: number; ok: true; result: HighlightResult } | { id: number; ok: false; error: string };

export function createShikiLoader() {
  let highlighterPromise: Promise<HighlighterCore> | undefined;
  let highlighterReady: HighlighterCore | undefined;
  const loadedLangs = new Set<SupportedLang>();
  const langPromises = new Map<SupportedLang, Promise<void>>();
  const loadedThemeNames = new Set<string>();

  const ensureLanguage = async (lang: SupportedLang, lightTheme: ThemeRegistration): Promise<HighlighterCore> => {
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
  };

  return {
    ensureLanguage,
    getReady: () => highlighterReady,
    isLangLoaded: (lang: SupportedLang) => loadedLangs.has(lang),
    hasPendingLangs: () => langPromises.size > 0,
    hasTheme: (name: string) => loadedThemeNames.has(name),
    dispose: () => {
      highlighterReady?.dispose();
      highlighterReady = undefined;
      highlighterPromise = undefined;
      loadedLangs.clear();
      loadedThemeNames.clear();
    },
  };
}
