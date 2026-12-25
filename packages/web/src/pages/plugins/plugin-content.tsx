import { readPluginMarkdown } from '@agentport/core/plugin-display';
import type { PluginFileInput } from '@agentport/shared';
import * as R from '@ui-sdk/react/resizable';
import * as Tr from '@ui-sdk/react/tree';
import * as I from 'lucide-react';
import { Fragment, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';

import { CodeBlock, CodeBlockCopyAllowed } from '../../components/code-block.js';
import { LazyMarkdown as Markdown } from '../../components/lazy-markdown.js';
import { Collapsible, CollapsibleContent } from '../../components/motion-collapsible.js';
import * as P from '../../components/page.js';
import { ReaderToolbar } from '../../components/reader-toolbar.js';
import * as ST from '../../components/states.js';
import { Badge } from '../../components/ui/badge.js';
import * as BC from '../../components/ui/breadcrumb.js';
import { Button } from '../../components/ui/button.js';
import { cn } from '../../lib/cn.js';
import { MEDIA_LG, useMediaQuery } from '../../lib/use-media-query.js';

export type Mode = 'read' | 'source';
type Dir = { name: string; path: string; dirs: Map<string, Dir>; files: PluginFileInput[] };

const PANEL_ID = 'plugin-detail-files-panel';
const TREE_ROW =
  'flex w-full min-w-0 items-center gap-1.5 rounded-icon border border-transparent px-2 py-1.5 text-left text-sm font-normal whitespace-nowrap select-none outline-none transition-colors duration-150 ease-out-soft group-focus-visible/tree-row:ring-2 group-focus-visible/tree-row:ring-ring';
const TREE_GRP =
  'ms-4 border-s border-line overflow-hidden transition-[height,opacity] duration-150 ease-out-soft h-(--tree-group-height) data-starting-style:h-0 data-starting-style:opacity-0 data-ending-style:h-0 data-ending-style:opacity-0';

const isMd = (p: string) => /\.md$/i.test(p);
const baseName = (p: string) => p.split('/').at(-1) ?? p;
export const fileTitle = (p: string) =>
  /^skills\/([^/]+)\/SKILL\.md$/i.exec(p)?.[1] ?? baseName(p).replace(/\.md$/i, '');
export const rootReadme = (fs: PluginFileInput[]) => fs.find((f) => /^readme\.md$/i.test(f.path));
export const defaultFile = (fs: PluginFileInput[]) => {
  const s = [...fs].sort((a, b) => a.path.localeCompare(b.path));
  return rootReadme(fs) ?? s.find((f) => /^skills\/.+\/SKILL\.md$/.test(f.path)) ?? s[0];
};
export const readmeForPage = (f: PluginFileInput, name: string) => {
  const p = readPluginMarkdown(f.content, fileTitle(f.path));
  if (p.issue !== undefined) return f;
  const m = /^(?:[ \t]*\r?\n)*[ \t]{0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*(?:\r?\n|$)/.exec(p.body);
  return m?.[1]?.trim() === name ? { ...f, content: p.body.slice(m[0].length) } : f;
};
export const idleState = (title: string, icon: ReactNode = <I.FileCode />, description?: string) => (
  <ST.EmptyState variant="idle" scale="inline" icon={icon} title={title} {...(description ? { description } : {})} />
);

function buildTree(fs: PluginFileInput[]): Tr.TreeItemData[] {
  const root: Dir = { name: '', path: '', dirs: new Map(), files: [] };
  for (const f of fs) {
    let cur = root;
    for (const seg of f.path.split('/').slice(0, -1)) {
      let next = cur.dirs.get(seg);
      if (!next) {
        next = { name: seg, path: cur.path ? `${cur.path}/${seg}` : seg, dirs: new Map(), files: [] };
        cur.dirs.set(seg, next);
      }
      cur = next;
    }
    cur.files.push(f);
  }
  const walk = (d: Dir): Tr.TreeItemData[] => {
    const list = [...d.files].sort((a, b) => baseName(a.path).localeCompare(baseName(b.path)));
    const entry = list.find((f) => baseName(f.path) === 'SKILL.md');
    const dirs = [...d.dirs.values()].sort((a, b) => a.name.localeCompare(b.name));
    return [
      ...(entry ? [{ value: entry.path, label: baseName(entry.path) }] : []),
      ...dirs.map((c) => ({ value: c.path, label: c.name, children: walk(c) })),
      ...list.filter((f) => f !== entry).map((f) => ({ value: f.path, label: baseName(f.path) })),
    ];
  };
  return walk(root);
}

export function PluginDoc(p: {
  file: PluginFileInput;
  mode?: Mode;
  files?: PluginFileInput[];
  onSelectFile?: (path: string) => void;
}) {
  const links = useMemo(
    () =>
      p.files && p.onSelectFile
        ? { from: p.file.path, files: new Set(p.files.map((i) => i.path)), onSelect: p.onSelectFile }
        : undefined,
    [p.file.path, p.files, p.onSelectFile],
  );
  if (!isMd(p.file.path) || p.mode === 'source')
    return p.file.content.length ? (
      <CodeBlock key={p.file.path} code={p.file.content} lineNumbers maxHeight="65vh" />
    ) : (
      idleState('文件内容为空')
    );
  const md = readPluginMarkdown(p.file.content, fileTitle(p.file.path));
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {md.issue !== undefined && <P.PageNote title="frontmatter 无法读取，以下为完整原文" description={md.issue} />}
      {md.issue !== undefined ? (
        <CodeBlock key={`${p.file.path}-raw`} code={p.file.content} lineNumbers maxHeight="65vh" />
      ) : !md.body.trim() ? (
        idleState('Markdown 正文为空')
      ) : (
        <Markdown text={md.body} staticContent {...(links ? { fileLinks: links } : {})} />
      )}
    </div>
  );
}

function TreeRows(p: { items: Tr.TreeItemData[]; onSelect: (path: string) => void }) {
  return p.items.map((item) => {
    const dir = item.children !== undefined;
    return (
      <Tr.TreeItem
        key={item.value}
        value={item.value}
        className="group/tree-row min-w-0 outline-none"
        onKeyDown={(e) => {
          if (e.key !== ' ' || e.defaultPrevented) return;
          e.preventDefault();
          if (dir) e.currentTarget.click();
          else p.onSelect(item.value);
        }}
      >
        <Tr.TreeItemLabel
          title={item.value}
          className={
            dir
              ? cn(TREE_ROW, 'text-fg hover:bg-hover')
              : (s) =>
                  cn(
                    TREE_ROW,
                    s.current
                      ? 'bg-selected font-medium text-selected-foreground hover:bg-selected'
                      : 'text-muted-foreground hover:bg-hover',
                  )
          }
        >
          {(s) => (
            <>
              {dir ? (
                <Tr.TreeItemIndicator className="flex size-4 shrink-0 items-center justify-center">
                  <I.ChevronRight
                    className={cn('transition-transform duration-150 ease-out-soft', s.expanded && 'rotate-90')}
                  />
                </Tr.TreeItemIndicator>
              ) : (
                <span aria-hidden="true" className="size-4 shrink-0" />
              )}
              {dir ? s.expanded ? <I.FolderOpen /> : <I.Folder /> : <I.FileText />}
              <span className="min-w-0 truncate">{item.label}</span>
            </>
          )}
        </Tr.TreeItemLabel>
        {item.children && (
          <Tr.TreeGroup className={TREE_GRP}>
            <TreeRows items={item.children} onSelect={p.onSelect} />
          </Tr.TreeGroup>
        )}
      </Tr.TreeItem>
    );
  });
}

export function PluginContent(p: {
  files: PluginFileInput[];
  file?: string | undefined;
  mode: Mode;
  onSelectFile: (path: string) => void;
  onSelectMode: (mode: Mode) => void;
}) {
  const wide = useMediaQuery(MEDIA_LG);
  const [filesOpen, setFilesOpen] = useState(false);
  const [filesOpenWide, setFilesOpenWide] = useState(true);
  const open = wide ? filesOpenWide : filesOpen;
  const filesBtn = useRef<HTMLButtonElement>(null);
  const filesPane = useRef<HTMLDivElement>(null);
  const focusOnOpen = useRef(false);
  const docScroll = useRef<HTMLDivElement>(null);
  const requested = p.file ? p.files.find((i) => i.path === p.file) : undefined;
  const selected = requested ?? defaultFile(p.files);
  const selectedPath = selected?.path;
  const { items, filePaths } = useMemo(
    () => ({ items: buildTree(p.files), filePaths: new Set(p.files.map((f) => f.path)) }),
    [p.files],
  );

  useEffect(() => {
    if (selectedPath && docScroll.current) docScroll.current.scrollTop = 0;
  }, [selectedPath]);
  useEffect(() => {
    if (!open || !focusOnOpen.current) return;
    focusOnOpen.current = false;
    const frame = requestAnimationFrame(() =>
      filesPane.current?.querySelector<HTMLElement>('[aria-current="page"],[role="treeitem"],[role="tree"]')?.focus(),
    );
    return () => cancelAnimationFrame(frame);
  }, [open]);

  if (!selected)
    return <ST.EmptyState variant="idle" scale="panel" icon={<I.FileCode />} title="此插件没有可预览文件" />;
  const pick = (v: string) => {
    if (!wide) {
      setFilesOpen(false);
      filesBtn.current?.focus();
    }
    p.onSelectFile(v);
  };
  const toggleLabel = open ? '收起文件列表' : '展开文件列表';
  const toggle = (e: React.MouseEvent<HTMLElement>) => {
    if (open) e.currentTarget.focus();
    else focusOnOpen.current = e.detail === 0;
    (wide ? setFilesOpenWide : setFilesOpen)(!open);
  };
  const toggleBtn = (
    <Button
      ref={filesBtn}
      variant="muted"
      size="icon"
      aria-label={toggleLabel}
      title={toggleLabel}
      aria-expanded={open}
      aria-controls={PANEL_ID}
      onClick={toggle}
    >
      <I.PanelLeftDashed />
    </Button>
  );
  const crumb = (
    <BC.Breadcrumb aria-label="文件路径">
      <BC.BreadcrumbList size="sm">
        {selected.path.split('/').map((seg, i, arr) => (
          <Fragment key={arr.slice(0, i + 1).join('/')}>
            {i > 0 && <BC.BreadcrumbSeparator />}
            <BC.BreadcrumbItem className="min-w-0 break-all">
              {i === arr.length - 1 ? (
                <BC.BreadcrumbPage className="break-all">{seg}</BC.BreadcrumbPage>
              ) : (
                <span className="break-all text-muted-foreground">{seg}</span>
              )}
            </BC.BreadcrumbItem>
          </Fragment>
        ))}
      </BC.BreadcrumbList>
    </BC.Breadcrumb>
  );
  const docPane = (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <div className="max-w-[75ch] shrink-0 ps-4 pb-4">
        <ReaderToolbar
          identity={crumb}
          {...(selected.executable ? { meta: <Badge variant="outline">可执行</Badge> } : {})}
          {...(isMd(selected.path) ? { mode: p.mode, onModeChange: p.onSelectMode } : {})}
          copy={{ value: selected.content, label: `复制 ${selected.path}` }}
          actions={toggleBtn}
        />
      </div>
      <div ref={docScroll} data-slot="plugin-content-scroll" className="min-h-0 flex-1 overflow-y-auto ps-4 pb-4">
        <div className="flex min-w-0 max-w-[75ch] flex-col gap-4">
          {p.file !== undefined && !requested && (
            <P.PageNote title="找不到这个文件" description={`插件里没有 ${p.file}，已显示默认文件。`} />
          )}
          <CodeBlockCopyAllowed.Provider value={false}>
            <PluginDoc file={selected} mode={p.mode} files={p.files} onSelectFile={p.onSelectFile} />
          </CodeBlockCopyAllowed.Provider>
        </div>
      </div>
    </div>
  );
  const tree = (
    <Tr.Tree
      aria-label="插件文件"
      id="plugin-detail-files-plugin-files"
      className="min-w-0"
      items={items}
      mode="none"
      current={selected.path}
      defaultExpanded={['skills', 'agents']}
      announcement={({ type }) => (type === 'expanded' ? '已展开' : type === 'collapsed' ? '已收起' : null)}
      onAction={(v) => filePaths.has(v) && pick(v)}
    >
      <TreeRows items={items} onSelect={pick} />
    </Tr.Tree>
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      {wide ? (
        <>
          {!open && <div id={PANEL_ID} hidden />}
          <R.Resizable orientation="horizontal" autoSaveId="plugin-detail-content" className="min-h-0 flex-1">
            {open && (
              <R.ResizablePanel id="files" defaultSize="240px" minSize="180px" maxSize="360px" className="min-h-0">
                <div ref={filesPane} id={PANEL_ID} className="h-full min-h-0 overflow-y-auto pb-4 pe-4">
                  {tree}
                </div>
              </R.ResizablePanel>
            )}
            {open && <R.ResizableHandle className="w-px border-r" aria-label="调整文件树宽度" />}
            <R.ResizablePanel id="document" minSize="320px" className="min-h-0">
              {docPane}
            </R.ResizablePanel>
          </R.Resizable>
        </>
      ) : (
        <>
          <div ref={filesPane} id={PANEL_ID} className="shrink-0">
            <Collapsible open={filesOpen} onOpenChange={setFilesOpen}>
              <CollapsibleContent animated>
                <div className="max-h-[40vh] overflow-y-auto border-b py-2">{tree}</div>
              </CollapsibleContent>
            </Collapsible>
          </div>
          {docPane}
        </>
      )}
    </div>
  );
}
