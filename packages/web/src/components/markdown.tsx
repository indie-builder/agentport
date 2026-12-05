import { code, type ThemeInput } from '@streamdown/code';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { type ComponentProps, memo, useDeferredValue, useMemo } from 'react';
import {
  type Components,
  defaultRehypePlugins,
  defaultRemarkPlugins,
  Streamdown,
} from 'streamdown';
import { cn } from '../lib/cn.js';

const TOKEN_SCOPES: [string[], string][] = [
  [['comment', 'string.quoted.docstring.multi'], 'token-comment'],
  [['string', 'markup.fenced_code', 'markup.inline'], 'token-string'],
  [
    [
      'entity.name.tag',
      'string.quoted',
      'string.regexp',
      'string.interpolated',
      'string.template',
      'keyword.other.template',
    ],
    'token-string-expression',
  ],
  [
    [
      'constant.numeric',
      'constant.language',
      'constant.other.placeholder',
      'variable.language.this',
      'variable.other.object',
      'variable.other.class',
      'variable.other.constant',
      'meta.property-name',
      'meta.property-value',
      'support',
    ],
    'token-constant',
  ],
  [
    [
      'keyword',
      'storage.modifier',
      'storage.type',
      'entity.name.tag.yaml',
      'punctuation.separator.key-value',
      'punctuation.definition.template-expression',
    ],
    'token-keyword',
  ],
  [
    [
      'support.function',
      'entity.name.type',
      'entity.other.inherited-class',
      'meta.function-call',
      'entity.other.attribute-name',
      'entity.name.function',
    ],
    'token-function',
  ],
  [['variable.parameter.function'], 'token-parameter'],
  [
    [
      'punctuation.definition.arguments',
      'punctuation.definition.dict',
      'punctuation.separator',
      'meta.function-call.arguments',
    ],
    'token-punctuation',
  ],
  [
    [
      'markup.underline.link',
      'punctuation.definition.metadata.markdown',
      'meta.link.inline.markdown',
    ],
    'token-link',
  ],
];

const grayscaleTheme = (name: string): ThemeInput => ({
  name,
  type: 'light',
  colors: {
    'editor.background': 'var(--shiki-background)',
    'editor.foreground': 'var(--shiki-foreground)',
  },
  tokenColors: TOKEN_SCOPES.map(([scope, key]) => ({
    scope,
    settings: { foreground: `var(--shiki-${key})` },
  })),
});

const SHIKI_THEMES: [ThemeInput, ThemeInput] = [
  grayscaleTheme('agentport-grayscale-light'),
  grayscaleTheme('agentport-grayscale-dark'),
];
const PLUGINS = { code };
const LINK_CLS =
  'break-words font-medium text-link underline decoration-line-strong underline-offset-2';
const CODE_CLS =
  '[&_p]:whitespace-pre-wrap [&_[data-streamdown=inline-code]]:bg-code [&_[data-streamdown=code-block]]:rounded-card [&_[data-streamdown=code-block]]:border-code-block-border [&_[data-streamdown=code-block]]:bg-code-block [&_[data-streamdown=code-block]]:text-code-block-fg [&_[data-streamdown=code-block-body]]:border-code-block-border [&_[data-streamdown=code-block-body]]:bg-transparent';
const PLUGIN_PREFIX = '#plugin-file=';

const heading =
  (Tag: 'h2' | 'h3' | 'h4' | 'h5' | 'h6', className: string) =>
  ({ children, node: _n, ...props }: ComponentProps<'h2'> & { node?: unknown }) => (
    <Tag {...props} className={className}>
      {children}
    </Tag>
  );

const baseComponents: Components = {
  h1: heading('h2', 'mt-5 mb-2 text-xl font-semibold'),
  h2: heading('h3', 'mt-4 mb-2 text-lg font-semibold'),
  h3: heading('h4', 'mt-3.5 mb-1.5 text-subheading font-semibold'),
  h4: heading('h5', 'mt-3 mb-1 text-subheading font-semibold'),
  h5: heading('h6', 'mt-3 mb-1 text-subheading font-semibold'),
  h6: heading('h6', 'mt-3 mb-1 text-subheading font-semibold'),
  a: ({ href, children, node: _n, ...props }: ComponentProps<'a'> & { node?: unknown }) =>
    href === 'streamdown:incomplete-link' ? (
      <span className={cn(LINK_CLS, 'text-fg')}>{children}</span>
    ) : (
      <a
        {...props}
        href={href}
        className={`${LINK_CLS} hover:decoration-primary`}
        {...(/^https?:\/\//i.test(href ?? '')
          ? { target: '_blank', rel: 'noreferrer noopener' }
          : {})}
      >
        {children}
      </a>
    ),
};

type MdNode = {
  type: string;
  value?: string;
  url?: string;
  identifier?: string;
  children?: MdNode[];
};

const htmlAsText = () => (tree: MdNode) => {
  const walk = (nodes: MdNode[]) => {
    for (let i = 0; i < nodes.length; i += 1) {
      const n = nodes[i];
      if (!n) continue;
      if (n.type === 'html') nodes[i] = { type: 'text', value: n.value ?? '' };
      else if (n.children) walk(n.children);
    }
  };
  walk(tree.children ?? []);
};

type RehypePlugins = NonNullable<Parameters<typeof Streamdown>[0]['rehypePlugins']>;
type RehypeTuple = Extract<RehypePlugins[number], readonly unknown[]>;
const STATIC_REHYPE: RehypePlugins = Object.entries(defaultRehypePlugins)
  .filter(([name]) => name !== 'raw' && name !== 'undoubleClobberPrefix')
  .map(([name, plugin]) =>
    name === 'sanitize'
      ? [(plugin as RehypeTuple)[0], { ...(plugin as RehypeTuple)[1], clobberPrefix: '' }]
      : plugin,
  );
const STATIC_REMARK = [...Object.values(defaultRemarkPlugins), htmlAsText];
type RemarkPlugins = NonNullable<Parameters<typeof Streamdown>[0]['remarkPlugins']>;

export interface MarkdownFileLinks {
  from: string;
  files: ReadonlySet<string>;
  onSelect: (path: string) => void;
}

function resolvePluginFile(
  from: string,
  href: string,
  files: ReadonlySet<string>,
): string | undefined {
  let clean = href.split(/[?#]/, 1)[0] ?? '';
  try {
    clean = decodeURIComponent(clean);
  } catch {
    return undefined;
  }
  const segs = href.startsWith('/') ? [] : from.split('/').slice(0, -1);
  for (const s of clean.split('/')) {
    if (!s || s === '.') continue;
    if (s === '..') {
      if (!segs.length) return undefined;
      segs.pop();
      continue;
    }
    segs.push(s);
  }
  const path = segs.join('/');
  return files.has(path) ? path : undefined;
}

const rewriteLinks = (opts: { from: string; files: string[] }) => (tree: MdNode) => {
  const files = new Set(opts.files);
  const rewriteUrl = (url: string): string | undefined => {
    if (url.startsWith('//')) return `https:${url}`;
    if (url.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(url)) return url;
    const p = resolvePluginFile(opts.from, url, files);
    return p === undefined ? undefined : `${PLUGIN_PREFIX}${encodeURIComponent(p)}`;
  };
  const defs = new Map<string, string | undefined>();
  const collect = (nodes: MdNode[]) => {
    for (const n of nodes) {
      if (n.type === 'definition')
        defs.set(String(n.identifier).toUpperCase(), rewriteUrl(n.url ?? ''));
      else if (n.children) collect(n.children);
    }
  };
  collect(tree.children ?? []);
  const walk = (nodes: MdNode[]) => {
    for (let i = 0; i < nodes.length; i += 1) {
      const n = nodes[i];
      if (!n) continue;
      if (n.type === 'link') {
        const url = rewriteUrl(n.url ?? '');
        if (url === undefined) nodes.splice(i, 1, ...(n.children ?? []));
        else nodes[i] = { ...n, url };
      } else if (n.type === 'linkReference') {
        const id = String(n.identifier).toUpperCase();
        if (defs.has(id)) {
          const url = defs.get(id);
          if (url === undefined) nodes.splice(i, 1, ...(n.children ?? []));
          else nodes[i] = { ...n, type: 'link', url };
        }
      } else if (n.children) walk(n.children);
    }
  };
  walk(tree.children ?? []);
};

const staticAnchor =
  (fileLinks?: MarkdownFileLinks) =>
  ({ href, children, node: _n, ...props }: ComponentProps<'a'> & { node?: unknown }) => {
    const url = href ?? '';
    let path: string | undefined;
    if (url.startsWith(PLUGIN_PREFIX)) {
      try {
        path = decodeURIComponent(url.slice(PLUGIN_PREFIX.length));
      } catch {}
    }
    if (path !== undefined) {
      return fileLinks?.files.has(path) ? (
        <ButtonPrimitive onClick={() => fileLinks.onSelect(path)} className={LINK_CLS}>
          {children}
        </ButtonPrimitive>
      ) : (
        <span className={cn(LINK_CLS, 'text-fg')}>{children}</span>
      );
    }
    if (!url.startsWith('#') && !(/^(https?:|mailto:)/i.test(url) || url.startsWith('//'))) {
      return <span className={cn(LINK_CLS, 'text-fg')}>{children}</span>;
    }
    return (
      <a
        {...props}
        href={url}
        className={`${LINK_CLS} hover:decoration-primary`}
        {...(url.startsWith('#') ? { target: undefined, rel: undefined } : {})}
        {...(/^https?:|^\/\//i.test(url) ? { target: '_blank', rel: 'noreferrer noopener' } : {})}
      >
        {children}
      </a>
    );
  };

export interface MarkdownProps {
  text: string;
  streaming?: boolean;
  className?: string;
  presentation?: 'body' | 'inherit';
  staticContent?: boolean;
  fileLinks?: MarkdownFileLinks;
}

export const Markdown = memo(function Markdown({
  text,
  streaming = false,
  className,
  presentation = 'body',
  staticContent = false,
  fileLinks,
}: MarkdownProps) {
  const deferred = useDeferredValue(text);
  const resolvedComponents = useMemo(
    () => (staticContent ? { ...baseComponents, a: staticAnchor(fileLinks) } : baseComponents),
    [staticContent, fileLinks],
  );
  const remarkPlugins = useMemo<RemarkPlugins>(
    () =>
      staticContent
        ? [
            ...STATIC_REMARK,
            [
              rewriteLinks,
              { from: fileLinks?.from ?? '', files: fileLinks ? [...fileLinks.files].sort() : [] },
            ],
          ]
        : STATIC_REMARK,
    [staticContent, fileLinks],
  );
  const live = streaming && !staticContent;
  return (
    <Streamdown
      {...(staticContent ? { rehypePlugins: STATIC_REHYPE, remarkPlugins } : {})}
      className={cn(
        'min-w-0',
        presentation !== 'inherit' && 'text-base text-fg',
        CODE_CLS,
        className,
      )}
      components={resolvedComponents}
      plugins={PLUGINS}
      shikiTheme={SHIKI_THEMES}
      mode={live ? 'streaming' : 'static'}
      isAnimating={live}
      animated={false}
    >
      {live ? deferred : text}
    </Streamdown>
  );
});
