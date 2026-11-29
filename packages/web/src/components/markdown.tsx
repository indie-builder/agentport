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

const SHIKI_SCOPES: Record<string, string> = {
  comment: 'comment string.quoted.docstring.multi',
  string: 'string markup.fenced_code markup.inline',
  'string-expression':
    'entity.name.tag string.quoted string.regexp string.interpolated string.template keyword.other.template',
  constant:
    'constant.numeric constant.language constant.other.placeholder variable.language.this variable.other.object variable.other.class variable.other.constant meta.property-name meta.property-value support',
  keyword:
    'keyword storage.modifier storage.type entity.name.tag.yaml punctuation.separator.key-value punctuation.definition.template-expression',
  function:
    'support.function entity.name.type entity.other.inherited-class meta.function-call entity.other.attribute-name entity.name.function',
  parameter: 'variable.parameter.function',
  punctuation:
    'punctuation.definition.arguments punctuation.definition.dict punctuation.separator meta.function-call.arguments',
  link: 'markup.underline.link punctuation.definition.metadata.markdown meta.link.inline.markdown',
};

const grayscaleTheme = (name: string): ThemeInput => ({
  name,
  type: 'light',
  colors: {
    'editor.background': 'var(--shiki-background)',
    'editor.foreground': 'var(--shiki-foreground)',
  },
  tokenColors: Object.entries(SHIKI_SCOPES).map(([k, scopes]) => ({
    scope: scopes.split(' '),
    settings: { foreground: `var(--shiki-token-${k})` },
  })),
});

const SHIKI_THEMES: [ThemeInput, ThemeInput] = [
  grayscaleTheme('agentport-grayscale-light'),
  grayscaleTheme('agentport-grayscale-dark'),
];
const PLUGINS = { code };
const LINK_CLASS =
  'break-words font-medium text-link underline decoration-line-strong underline-offset-2';
const HEADINGS = [
  ['h1', 'h2', 'mt-5 mb-2 text-xl font-semibold'],
  ['h2', 'h3', 'mt-4 mb-2 text-lg font-semibold'],
  ['h3', 'h4', 'mt-3.5 mb-1.5 text-subheading font-semibold'],
  ['h4', 'h5', 'mt-3 mb-1 text-subheading font-semibold'],
  ['h5', 'h6', 'mt-3 mb-1 text-subheading font-semibold'],
  ['h6', 'h6', 'mt-3 mb-1 text-subheading font-semibold'],
] as const;

type AnchorProps = ComponentProps<'a'> & { node?: unknown };

const createAnchor =
  (staticMode: boolean, fileLinks?: MarkdownFileLinks) =>
  ({ href, children, node: _node, ...props }: AnchorProps) => {
    const url = href ?? '';
    // 流式中的未闭合链接由 remend 标成哨兵值，不能变成可点击的相对地址。
    if (!staticMode && url === 'streamdown:incomplete-link') {
      return <span className={cn(LINK_CLASS, 'text-fg')}>{children}</span>;
    }
    if (staticMode) {
      const path = url.startsWith(PLUGIN_FILE_PREFIX)
        ? decodeSafe(url.slice(PLUGIN_FILE_PREFIX.length))
        : undefined;
      if (path !== undefined) {
        return fileLinks?.files.has(path) ? (
          <ButtonPrimitive onClick={() => fileLinks.onSelect(path)} className={LINK_CLASS}>
            {children}
          </ButtonPrimitive>
        ) : (
          <span className={cn(LINK_CLASS, 'text-fg')}>{children}</span>
        );
      }
      if (!url.startsWith('#') && !(/^(https?:|mailto:)/i.test(url) || url.startsWith('//'))) {
        return <span className={cn(LINK_CLASS, 'text-fg')}>{children}</span>;
      }
    }
    const external = staticMode ? /^https?:|^\/\//i.test(url) : /^https?:\/\//i.test(url);
    return (
      <a
        {...props}
        href={url}
        className={`${LINK_CLASS} hover:decoration-primary`}
        {...(staticMode && url.startsWith('#') ? { target: undefined, rel: undefined } : {})}
        {...(external ? { target: '_blank', rel: 'noreferrer noopener' } : {})}
      >
        {children}
      </a>
    );
  };

/** 外链新开页并补齐 noopener；Streamdown 默认只给 noreferrer。 */
const components: Components = {
  ...Object.fromEntries(
    HEADINGS.map(([from, Tag, className]) => [
      from,
      ({ children, node: _node, ...props }: ComponentProps<'h2'> & { node?: unknown }) => (
        <Tag {...props} className={className}>
          {children}
        </Tag>
      ),
    ]),
  ),
  a: createAnchor(false),
};

const CODE_BLOCK_CLASS =
  '[&_[data-streamdown=inline-code]]:bg-code [&_[data-streamdown=code-block]]:rounded-card [&_[data-streamdown=code-block]]:border-code-block-border [&_[data-streamdown=code-block]]:bg-code-block [&_[data-streamdown=code-block]]:text-code-block-fg [&_[data-streamdown=code-block-body]]:border-code-block-border [&_[data-streamdown=code-block-body]]:bg-transparent';
const CLASS_BY_PRESENTATION = {
  body: `min-w-0 text-base text-fg [&_p]:whitespace-pre-wrap ${CODE_BLOCK_CLASS}`,
  inherit: `min-w-0 [&_p]:whitespace-pre-wrap ${CODE_BLOCK_CLASS}`,
} as const;

type MarkdownNode = {
  type: string;
  value?: string;
  url?: string;
  identifier?: string;
  children?: MarkdownNode[];
};
type RehypePlugins = NonNullable<Parameters<typeof Streamdown>[0]['rehypePlugins']>;
type RehypeTuple = Extract<RehypePlugins[number], readonly unknown[]>;
type RemarkPlugins = NonNullable<Parameters<typeof Streamdown>[0]['remarkPlugins']>;

const htmlAsText = () => (tree: MarkdownNode) => {
  const walk = (nodes: MarkdownNode[]) => {
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      if (!node) continue;
      if (node.type === 'html') nodes[i] = { type: 'text', value: node.value ?? '' };
      else if (node.children) walk(node.children);
    }
  };
  walk(tree.children ?? []);
};

const STATIC_REHYPE_PLUGINS: RehypePlugins = Object.entries(defaultRehypePlugins)
  .filter(([name]) => name !== 'raw' && name !== 'undoubleClobberPrefix')
  .map(([name, plugin]) => {
    if (name !== 'sanitize') return plugin;
    const [sanitize, schema] = plugin as RehypeTuple;
    return [sanitize, { ...schema, clobberPrefix: '' }];
  });
const STATIC_REMARK_PLUGINS = [...Object.values(defaultRemarkPlugins), htmlAsText];

/** 本地文件链接的 fragment 前缀；harden 放行纯 fragment，且不会改写其中的路径。 */
const PLUGIN_FILE_PREFIX = '#plugin-file=';
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

export interface MarkdownFileLinks {
  from: string;
  files: ReadonlySet<string>;
  onSelect: (path: string) => void;
}

const decodeSafe = (value: string): string | undefined => {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
};

function resolvePluginFile(
  from: string,
  href: string,
  files: ReadonlySet<string>,
): string | undefined {
  const clean = decodeSafe(href.split(/[?#]/, 1)[0] ?? '');
  if (clean === undefined) return undefined;
  const segments = href.startsWith('/') ? [] : from.split('/').slice(0, -1);
  for (const segment of clean.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (segments.length === 0) return undefined;
      segments.pop();
    } else segments.push(segment);
  }
  const path = segments.join('/');
  return files.has(path) ? path : undefined;
}

/**
 * 本地文件链接在 harden 之前换成只含 fragment 的 token：harden 会重写相对 URL
 * （裸路径被拦、`..` 被塌到根、`//host` 丢 host），原始语义只有 mdast 阶段还完整。
 * 引用式链接在这里按 definition 解析成普通 link，才能和行内链接走同一套规则。
 * 参数走插件 options，流式解析器按插件名 + options 缓存处理器，闭包会让不同文件复用旧映射。
 */
const rewriteLinks = (options: { from: string; files: string[] }) => (tree: MarkdownNode) => {
  const files = new Set(options.files);
  const rewriteUrl = (url: string): string | undefined => {
    if (url.startsWith('//')) return `https:${url}`;
    if (url.startsWith('#') || URL_SCHEME.test(url)) return url;
    const path = resolvePluginFile(options.from, url, files);
    return path === undefined ? undefined : `${PLUGIN_FILE_PREFIX}${encodeURIComponent(path)}`;
  };
  const defs = new Map<string, string | undefined>();
  const walk = (nodes: MarkdownNode[], mode: 'collect' | 'rewrite') => {
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      if (!node) continue;
      if (mode === 'collect') {
        if (node.type === 'definition')
          defs.set(String(node.identifier).toUpperCase(), rewriteUrl(node.url ?? ''));
        else if (node.children) walk(node.children, mode);
        continue;
      }
      const refId = String(node.identifier).toUpperCase();
      if (node.type === 'link' || (node.type === 'linkReference' && defs.has(refId))) {
        const url = node.type === 'linkReference' ? defs.get(refId) : rewriteUrl(node.url ?? '');
        if (url === undefined) nodes.splice(i, 1, ...(node.children ?? []));
        else nodes[i] = { ...node, type: 'link', url };
      } else if (node.children) walk(node.children, mode);
    }
  };
  walk(tree.children ?? [], 'collect');
  walk(tree.children ?? [], 'rewrite');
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
  const resolvedComponents = useMemo<Components>(
    () => (staticContent ? { ...components, a: createAnchor(true, fileLinks) } : components),
    [staticContent, fileLinks],
  );
  // 插件与其 options 以元组传入，解析器据此缓存处理器；options 必须完整描述映射。
  const remarkPlugins = useMemo<RemarkPlugins>(
    () =>
      staticContent
        ? [
            ...STATIC_REMARK_PLUGINS,
            [
              rewriteLinks,
              { from: fileLinks?.from ?? '', files: fileLinks ? [...fileLinks.files].sort() : [] },
            ],
          ]
        : STATIC_REMARK_PLUGINS,
    [staticContent, fileLinks],
  );
  const live = streaming && !staticContent;
  return (
    <Streamdown
      {...(staticContent
        ? { mode: 'static' as const, rehypePlugins: STATIC_REHYPE_PLUGINS, remarkPlugins }
        : {})}
      className={cn(CLASS_BY_PRESENTATION[presentation], className)}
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
