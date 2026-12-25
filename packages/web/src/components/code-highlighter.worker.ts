import type { ThemeRegistration } from 'shiki/core';

import {
  createShikiLoader,
  type HighlightWorkerRequest,
  type HighlightWorkerResponse,
  resolveLanguage,
} from './code-highlighter-langs.js';

const shikiLoader = createShikiLoader();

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
    void shikiLoader.ensureLanguage(req.lang, req.defaultTheme).catch(() => {});
    return;
  }
  void shikiLoader
    .ensureLanguage(req.lang, req.defaultTheme)
    .then((hl) => {
      const theme = shikiLoader.hasTheme(req.themeName)
        ? req.themeName
        : (req.defaultTheme.name ?? 'agentport-grayscale-light');
      const result = hl.codeToTokens(req.code, { lang: req.lang, theme });
      reply({ id: req.id, ok: true, result });
    })
    .catch((err: unknown) => {
      reply({ id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) });
    });
});
