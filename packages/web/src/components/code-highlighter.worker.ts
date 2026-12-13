import type { HighlighterCore, ThemeRegistration } from 'shiki/core';

import {
  type HighlightWorkerRequest,
  type HighlightWorkerResponse,
  LANG_LOADERS,
  resolveLanguage,
  type SupportedLang,
} from './code-highlighter-langs.js';

let highlighterPromise: Promise<HighlighterCore> | undefined;
let highlighterReady: HighlighterCore | undefined;
const loadedLangs = new Set<SupportedLang>();
const langPromises = new Map<SupportedLang, Promise<void>>();
const loadedThemeNames = new Set<string>();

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

function isThemeRegistration(v: unknown): v is ThemeRegistration {
  return typeof v === 'object' && v !== null;
}

function parseWorkerRequest(data: unknown): HighlightWorkerRequest | null {
  if (typeof data !== 'object' || data === null) return null;
  const r = data as Record<string, unknown>;
  const lang = typeof r.lang === 'string' ? resolveLanguage(r.lang) : undefined;
  if (!lang || !isThemeRegistration(r.defaultTheme)) return null;
  if (r.type === 'preload') return { type: 'preload', lang, defaultTheme: r.defaultTheme };
  if (
    r.type === 'highlight' &&
    typeof r.id === 'number' &&
    typeof r.code === 'string' &&
    typeof r.themeName === 'string'
  )
    return {
      type: 'highlight',
      id: r.id,
      code: r.code,
      lang,
      themeName: r.themeName,
      defaultTheme: r.defaultTheme,
    };
  return null;
}

function reply(msg: HighlightWorkerResponse): void {
  self.postMessage(msg);
}

self.addEventListener('message', (event: MessageEvent) => {
  const req = parseWorkerRequest(event.data);
  if (!req) return;
  if (req.type === 'preload') {
    void ensureLanguage(req.lang, req.defaultTheme).catch(() => {});
    return;
  }
  void ensureLanguage(req.lang, req.defaultTheme)
    .then((hl) => {
      const theme = loadedThemeNames.has(req.themeName)
        ? req.themeName
        : (req.defaultTheme.name ?? 'agentport-grayscale-light');
      const result = hl.codeToTokens(req.code, { lang: req.lang, theme });
      reply({ id: req.id, ok: true, result });
    })
    .catch((err: unknown) => {
      reply({ id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) });
    });
});
