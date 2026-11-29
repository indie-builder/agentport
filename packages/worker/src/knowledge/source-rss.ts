import { sha256Hex } from '@agentport/core';
import { parseFeed, parseJsonFeed } from 'feedsmith';
import { z } from 'zod';
import { createHtmlToMarkdown } from './source-connector-kit.js';
import { textContentType } from './source-formats.js';
import {
  fetchChecked,
  readCapped,
  sourceNetworkOptions,
  validateSourceUrl,
} from './source-http.js';
import { sanitizeSegment, uniquePath } from './source-paths.js';
import type { SourceConfig, SourceItem, SourceSnapshot } from './source-types.js';
import { isAbort, parseCursor, signalOption } from './source-utils.js';

type FeedEntry = { id: string; title: string; link: string; html: string; summary: string };

const htmlToMarkdown = createHtmlToMarkdown();

function articleBody(html: string): string {
  const article = /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(html)?.[1];
  const body = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html)?.[1];
  const markdown = htmlToMarkdown(article ?? body ?? html);
  if (!markdown) throw new Error('article page had no readable text');
  return markdown;
}

function feedEntries(source: string): { feedTitle: string; entries: FeedEntry[] } {
  const parsed = source.trimStart().startsWith('{')
    ? { format: 'json' as const, feed: parseJsonFeed(source) }
    : parseFeed(source);
  if (parsed.format === 'json') {
    const { feed } = parsed;
    const entries = (feed.items ?? []).flatMap((item) => {
      const link = item.url ?? item.external_url ?? '';
      const id = String(item.id ?? '') || link || item.title || '';
      return id
        ? [
            {
              id,
              title: item.title ?? '',
              link,
              html: item.content_html ?? item.content_text ?? '',
              summary: item.summary ?? '',
            },
          ]
        : [];
    });
    return { feedTitle: feed.title ?? '', entries };
  }
  if (parsed.format === 'atom') {
    const { feed } = parsed;
    const entries = (feed.entries ?? []).flatMap((entry) => {
      const id = entry.id || entry.title?.value || '';
      return id
        ? [
            {
              id,
              title: entry.title?.value ?? '',
              link:
                entry.links?.find((link) => link.rel === undefined || link.rel === 'alternate')
                  ?.href ?? '',
              html: entry.content?.value ?? '',
              summary: entry.summary?.value ?? '',
            },
          ]
        : [];
    });
    return { feedTitle: feed.title?.value ?? '', entries };
  }
  const { feed } = parsed;
  const entries = (feed.items ?? []).flatMap((item) => {
    const link = item.link ?? '';
    // RDF has no guid; its id falls back to the link, so an empty link still skips the item.
    const id = ('guid' in item ? item.guid?.value : undefined) ?? link;
    return id
      ? [
          {
            id,
            title: item.title ?? '',
            link,
            html: item.content?.encoded || item.description || '',
            summary: item.description ?? '',
          },
        ]
      : [];
  });
  return { feedTitle: feed.title ?? '', entries };
}

const rssCursorSchema = z.object({
  version: z.literal(1),
  initial: z.boolean(),
  itemHashes: z.record(z.string(), z.string()),
});

async function fetchFeedSource(config: SourceConfig, signal: AbortSignal | undefined) {
  const origins = sourceNetworkOptions(config);
  const feedUrl = await validateSourceUrl(config.url, origins);
  const headers = Object.fromEntries(
    Object.entries(config.credentials).filter(([name]) => name.trim() !== ''),
  );
  const response = await fetchChecked(feedUrl.href, {
    headers,
    authOrigin: feedUrl.origin,
    ...origins,
    ...signalOption(signal),
  });
  const source = await readCapped(response, 'feed');
  return { feedUrl, origins, ...feedEntries(source) };
}

export async function probeRss(
  config: SourceConfig,
  signal: AbortSignal | undefined,
): Promise<void> {
  await fetchFeedSource(config, signal);
}

export async function readRss(
  config: SourceConfig,
  cursor: Record<string, unknown> | undefined,
  signal: AbortSignal | undefined,
): Promise<SourceSnapshot> {
  signal?.throwIfAborted();
  const previous = parseCursor('rss', rssCursorSchema, cursor);
  const { feedUrl, origins, feedTitle, entries } = await fetchFeedSource(config, signal);
  const feedDir = sanitizeSegment(feedTitle, 'feed');

  const usedPaths = new Set<string>();
  const items: SourceItem[] = [];
  const itemHashes: Record<string, string> = {};

  for (const entry of entries) {
    signal?.throwIfAborted();
    const title = entry.title.trim() || 'untitled';
    const externalId = `${feedUrl.href}:${entry.id}`;

    let body = '';
    let completeness: 'full' | 'summary' = 'summary';
    if (entry.link) {
      try {
        const page = await fetchChecked(entry.link, { ...origins, ...signalOption(signal) });
        const pageType = page.headers.get('content-type');
        if (pageType === null || textContentType(pageType)) {
          body = articleBody(await readCapped(page, 'article'));
          completeness = 'full';
        } else {
          await page.body?.cancel();
        }
      } catch (err) {
        if (isAbort(err, signal)) throw err;
      }
    }
    if (!body) body = htmlToMarkdown(entry.html) || htmlToMarkdown(entry.summary) || entry.summary;

    const path = uniquePath(
      `${feedDir}/${sanitizeSegment(title, 'untitled')}.md`,
      usedPaths,
      entry.id,
    );
    itemHashes[externalId] = sha256Hex(`${title}\u0000${body}`).slice(0, 16);
    items.push({
      externalId,
      title,
      path,
      sourceUrl: entry.link || feedUrl.href,
      content: body,
      mimeType: 'text/markdown',
      completeness,
    });
  }

  return {
    items,
    cursor: { version: 1, initial: previous === undefined, itemHashes },
    // A feed only exposes a recent window, so its absence never proves deletion.
    complete: false,
  };
}
