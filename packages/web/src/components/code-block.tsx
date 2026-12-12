import { createContext, type CSSProperties, memo, type ReactNode, useContext, useMemo, useState } from 'react';

import { cn } from '../lib/cn.js';
import { CopyButton } from './copy-button.js';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from './motion-collapsible.js';

export const CodeBlockCopyAllowed = createContext(true);
export const LARGE_CONTENT_CHARS = 64 * 1024;
const JSON_TOKEN =
  /"(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*"\s*:|"(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*"|\b(?:true|false|(null))\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

function highlightJson(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;
  let idx = 0;
  for (const m of text.matchAll(JSON_TOKEN)) {
    if (m.index > last) nodes.push(text.slice(last, m.index));
    nodes.push(
      <span key={idx++} className={m[1] === 'null' ? 'text-code-block-dim' : 'text-code-block-fg'}>
        {m[0]}
      </span>,
    );
    last = m.index + m[0].length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

export function prettyJson(value: unknown): string {
  try {
    return typeof value === 'string'
      ? JSON.stringify(JSON.parse(value), null, 2)
      : (JSON.stringify(value, null, 2) ?? String(value));
  } catch {
    return String(value);
  }
}

const CodeLines = memo(function CodeLines({
  code,
  lineNumbers,
  json,
}: {
  code: string;
  lineNumbers: boolean;
  json: boolean;
}) {
  return (
    <code className="block">
      {code.split('\n').map((line, i) => (
        // oxlint-disable-next-line react/no-array-index-key -- 代码行没有稳定 id，行号即身份
        <span key={i} className="flex min-w-max px-3">
          {lineNumbers && (
            <span
              aria-hidden="true"
              className="mr-3 inline-block w-8 shrink-0 select-none text-right text-code-block-faint"
            >
              {i + 1}
            </span>
          )}
          <span className="whitespace-pre text-code-block-fg">{json ? highlightJson(line) : line || ' '}</span>
        </span>
      ))}
    </code>
  );
});

export function CodeBlock({
  code,
  lineNumbers = false,
  maxHeight = '65vh',
  className,
  copyLabel = '复制',
  json = false,
  copyable = true,
}: {
  code: string;
  lineNumbers?: boolean;
  maxHeight?: string;
  className?: string;
  copyLabel?: string;
  json?: boolean;
  copyable?: boolean;
}) {
  const copyAllowed = useContext(CodeBlockCopyAllowed);
  const [expanded, setExpanded] = useState(false);
  const large = code.length > LARGE_CONTENT_CHARS;
  return (
    <Collapsible
      open={!large || expanded}
      onOpenChange={setExpanded}
      className={cn(
        'cds-code-surface group relative overflow-hidden rounded-card border border-code-block-border bg-code-block text-code-block-fg',
        className,
      )}
    >
      {large && (
        <CollapsibleTrigger className="px-3 py-2 text-xs hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-code-block-fg">
          {expanded ? '收起内容' : '内容过大，点击查看'}
        </CollapsibleTrigger>
      )}
      <CollapsibleContent animated>
        {copyable && copyAllowed && (
          <span className="absolute right-2 top-2 z-10 inline-flex [@media(hover:hover)_and_(pointer:fine)]:opacity-0 transition-opacity duration-150 ease-out-soft group-focus-within:opacity-100 has-focus-visible:opacity-100 group-hover:opacity-100">
            <CopyButton value={code} label={copyLabel} showLabel />
          </span>
        )}
        <section
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- 滚动容器必须进入键盘序列才能滚动
          tabIndex={0}
          aria-label="代码内容"
          className={cn(
            'overflow-auto overscroll-contain focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-code-block-fg',
            maxHeight !== undefined && 'max-h-(--code-max-h)',
          )}
          style={maxHeight !== undefined ? ({ '--code-max-h': maxHeight } as CSSProperties) : undefined}
        >
          <pre className="py-3 font-mono text-xs leading-5">
            <CodeLines code={code} lineNumbers={lineNumbers} json={json} />
          </pre>
        </section>
      </CollapsibleContent>
    </Collapsible>
  );
}

export function JsonBlock({ value, maxHeight = '20rem' }: { value: unknown; maxHeight?: string }) {
  const [expanded, setExpanded] = useState(false);
  const rawLarge = typeof value === 'string' && value.length > LARGE_CONTENT_CHARS;
  const formatted = useMemo(() => (rawLarge && !expanded ? null : prettyJson(value)), [value, rawLarge, expanded]);
  if (rawLarge && !expanded) {
    return (
      <Collapsible
        open={false}
        onOpenChange={setExpanded}
        className="cds-code-surface group relative overflow-hidden rounded-card border border-code-block-border bg-code-block text-code-block-fg"
      >
        <CollapsibleTrigger className="px-3 py-2 text-xs hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-code-block-fg">
          内容过大，点击查看
        </CollapsibleTrigger>
        <CollapsibleContent animated>{null}</CollapsibleContent>
      </Collapsible>
    );
  }
  return <CodeBlock code={formatted ?? ''} lineNumbers={false} json maxHeight={maxHeight} />;
}

export function CollapsibleText({ text, className }: { text: string; className?: string }) {
  const [open, setOpen] = useState(false);
  if (text.length <= LARGE_CONTENT_CHARS) return <div className={className}>{text}</div>;
  return (
    <Collapsible open={open} onOpenChange={setOpen} className={className}>
      <CollapsibleTrigger className="text-xs text-fg hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        {open ? '收起内容' : '内容过大，点击查看'}
      </CollapsibleTrigger>
      <CollapsibleContent animated className="pt-1">
        {text}
      </CollapsibleContent>
    </Collapsible>
  );
}
