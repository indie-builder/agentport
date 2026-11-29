import { readPluginMarkdown } from '@agentport/core/plugin-display';
import type { PluginFileInput } from '@agentport/shared';
import { Resizable, ResizableHandle, ResizablePanel } from '@ui-sdk/react/resizable';
import {
  Tree,
  TreeGroup,
  TreeItem,
  type TreeItemData,
  TreeItemIndicator,
  TreeItemLabel,
} from '@ui-sdk/react/tree';
import {
  ChevronRight,
  FileCode,
  FileText,
  Folder,
  FolderOpen,
  PanelLeftDashed,
} from 'lucide-react';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { CodeBlock, CodeBlockCopyAllowed } from '../../components/code-block.js';
import { Markdown, type MarkdownFileLinks } from '../../components/markdown.js';
import { Collapsible, CollapsibleContent } from '../../components/motion-collapsible.js';
import { PageNote } from '../../components/page.js';
import { ReaderToolbar } from '../../components/reader-toolbar.js';
import { EmptyState } from '../../components/states.js';
import { Badge } from '../../components/ui/badge.js';
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '../../components/ui/breadcrumb.js';
import { Button } from '../../components/ui/button.js';
import { cn } from '../../lib/cn.js';
import { MEDIA_LG, useMediaQuery } from '../../lib/use-media-query.js';

export type PluginViewMode = 'read' | 'source';

const FILES_PANEL_ID = 'plugin-detail-files-panel';
const DEFAULT_OPEN = ['skills', 'agents'];
const ENTRY_FILE = 'SKILL.md';
const ROW_CLASS =
  'flex w-full min-w-0 items-center gap-1.5 rounded-icon border border-transparent px-2 py-1.5 text-left text-sm font-normal whitespace-nowrap select-none outline-none transition-colors duration-150 ease-out-soft group-focus-visible/tree-row:ring-2 group-focus-visible/tree-row:ring-ring';
const GROUP_CLASS =
  'ms-4 border-s border-line overflow-hidden transition-[height,opacity] duration-150 ease-out-soft h-(--tree-group-height) data-starting-style:h-0 data-starting-style:opacity-0 data-ending-style:h-0 data-ending-style:opacity-0';

export function pluginFileTitle(path: string): string {
  const skill = /^skills\/([^/]+)\/SKILL\.md$/i.exec(path);
  if (skill?.[1]) return skill[1];
  const base = path.split('/').at(-1) ?? path;
  return base.replace(/\.md$/i, '');
}

const isPluginMarkdown = (path: string) => /\.md$/i.test(path);
const basename = (path: string) => path.split('/').at(-1) ?? path;

export function rootReadme(files: PluginFileInput[]): PluginFileInput | undefined {
  return files.find((file) => /^readme\.md$/i.test(file.path));
}

export function defaultPluginFile(files: PluginFileInput[]): PluginFileInput | undefined {
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
  return (
    rootReadme(files) ??
    sorted.find((file) => /^skills\/.+\/SKILL\.md$/.test(file.path)) ??
    sorted[0]
  );
}

export function PluginDocument({
  file,
  mode = 'read',
  onSelectFile,
  files,
}: {
  file: PluginFileInput;
  mode?: PluginViewMode;
  onSelectFile?: (path: string) => void;
  files?: PluginFileInput[];
}) {
  const links = useMemo<MarkdownFileLinks | undefined>(() => {
    if (files === undefined || onSelectFile === undefined) return undefined;
    return {
      from: file.path,
      files: new Set(files.map((item) => item.path)),
      onSelect: onSelectFile,
    };
  }, [file.path, files, onSelectFile]);

  if (!isPluginMarkdown(file.path) || mode === 'source') {
    return file.content.length === 0 ? (
      <EmptyState
        variant="idle"
        scale="inline"
        icon={<FileCode aria-hidden="true" />}
        title="文件内容为空"
      />
    ) : (
      <CodeBlock key={file.path} code={file.content} lineNumbers maxHeight="65vh" />
    );
  }

  const parsed = readPluginMarkdown(file.content, pluginFileTitle(file.path));
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {parsed.issue !== undefined ? (
        <>
          <PageNote title="frontmatter 无法读取，以下为完整原文" description={parsed.issue} />
          <CodeBlock key={`${file.path}-raw`} code={file.content} lineNumbers maxHeight="65vh" />
        </>
      ) : parsed.body.trim() === '' ? (
        <EmptyState
          variant="idle"
          scale="inline"
          icon={<FileCode aria-hidden="true" />}
          title="Markdown 正文为空"
        />
      ) : (
        <Markdown
          text={parsed.body}
          staticContent
          {...(links === undefined ? {} : { fileLinks: links })}
        />
      )}
    </div>
  );
}

interface FolderNode {
  name: string;
  path: string;
  folders: Map<string, FolderNode>;
  files: PluginFileInput[];
}

function buildTree(files: PluginFileInput[]): FolderNode {
  const root: FolderNode = { name: '', path: '', folders: new Map(), files: [] };
  for (const file of files) {
    const segments = file.path.split('/');
    let folder = root;
    for (const segment of segments.slice(0, -1)) {
      const path = folder.path === '' ? segment : `${folder.path}/${segment}`;
      let child = folder.folders.get(segment);
      if (!child) {
        child = { name: segment, path, folders: new Map(), files: [] };
        folder.folders.set(segment, child);
      }
      folder = child;
    }
    folder.files.push(file);
  }
  return root;
}

function toTreeItems(folder: FolderNode): TreeItemData[] {
  const files = [...folder.files].sort((a, b) => basename(a.path).localeCompare(basename(b.path)));
  const entry = files.find((file) => basename(file.path) === ENTRY_FILE);
  const rest = entry === undefined ? files : files.filter((file) => file !== entry);
  const folders = [...folder.folders.values()].sort((a, b) => a.name.localeCompare(b.name));
  return [
    ...(entry === undefined ? [] : [{ value: entry.path, label: basename(entry.path) }]),
    ...folders.map((child) => ({
      value: child.path,
      label: child.name,
      children: toTreeItems(child),
    })),
    ...rest.map((file) => ({ value: file.path, label: basename(file.path) })),
  ];
}

function FileTreeRows({
  items,
  onSelect,
}: {
  items: TreeItemData[];
  onSelect: (path: string) => void;
}) {
  return items.map((item) => {
    const folder = item.children !== undefined;
    return (
      <TreeItem
        key={item.value}
        value={item.value}
        className="group/tree-row min-w-0 outline-none"
        onKeyDown={(event) => {
          if (event.key !== ' ' || event.defaultPrevented) return;
          event.preventDefault();
          if (folder) event.currentTarget.click();
          else onSelect(item.value);
        }}
      >
        <TreeItemLabel
          title={item.value}
          className={
            folder
              ? cn(ROW_CLASS, 'text-fg hover:bg-hover')
              : (state) =>
                  cn(
                    ROW_CLASS,
                    state.current
                      ? 'bg-selected font-medium text-selected-foreground hover:bg-selected'
                      : 'text-muted-foreground hover:bg-hover',
                  )
          }
        >
          {(state) => (
            <>
              {folder ? (
                <TreeItemIndicator className="flex size-4 shrink-0 items-center justify-center">
                  <ChevronRight
                    aria-hidden="true"
                    className={cn(
                      'transition-transform duration-150 ease-out-soft',
                      state.expanded && 'rotate-90',
                    )}
                  />
                </TreeItemIndicator>
              ) : (
                <span aria-hidden="true" className="size-4 shrink-0" />
              )}
              {folder ? (
                state.expanded ? (
                  <FolderOpen aria-hidden="true" />
                ) : (
                  <Folder aria-hidden="true" />
                )
              ) : (
                <FileText aria-hidden="true" />
              )}
              <span className="min-w-0 truncate">{item.label}</span>
            </>
          )}
        </TreeItemLabel>
        {item.children === undefined ? null : (
          <TreeGroup className={GROUP_CLASS}>
            <FileTreeRows items={item.children} onSelect={onSelect} />
          </TreeGroup>
        )}
      </TreeItem>
    );
  });
}

function PluginFileTree({
  files,
  selectedPath,
  onSelect,
}: {
  files: PluginFileInput[];
  selectedPath?: string;
  onSelect: (path: string) => void;
}) {
  const { items, filePaths } = useMemo(
    () => ({
      items: toTreeItems(buildTree(files)),
      filePaths: new Set(files.map((file) => file.path)),
    }),
    [files],
  );

  if (files.length === 0) {
    return (
      <EmptyState
        variant="idle"
        scale="inline"
        icon={<FileCode aria-hidden="true" />}
        title="此插件没有可预览文件"
      />
    );
  }

  return (
    <Tree
      aria-label="插件文件"
      id="plugin-detail-files-plugin-files"
      className="min-w-0"
      items={items}
      mode="none"
      current={selectedPath ?? null}
      defaultExpanded={DEFAULT_OPEN}
      announcement={({ type }) =>
        type === 'expanded' ? '已展开' : type === 'collapsed' ? '已收起' : null
      }
      onAction={(value) => {
        if (filePaths.has(value)) onSelect(value);
      }}
    >
      <FileTreeRows items={items} onSelect={onSelect} />
    </Tree>
  );
}

export function PluginFilesSection({
  files,
  file,
  mode,
  onSelectFile,
  onSelectMode,
}: {
  files: PluginFileInput[];
  file: string | undefined;
  mode: PluginViewMode;
  onSelectFile: (path: string) => void;
  onSelectMode: (mode: PluginViewMode) => void;
}) {
  const wide = useMediaQuery(MEDIA_LG);
  const [filesOpen, setFilesOpen] = useState(false);
  const [filesOpenWide, setFilesOpenWide] = useState(true);
  const open = wide ? filesOpenWide : filesOpen;
  const filesButton = useRef<HTMLButtonElement>(null);
  const filesPane = useRef<HTMLDivElement>(null);
  const focusFilesOnOpen = useRef(false);
  const docScroll = useRef<HTMLDivElement>(null);

  const requested = file === undefined ? undefined : files.find((item) => item.path === file);
  const stale = file !== undefined && requested === undefined;
  const selected = requested ?? defaultPluginFile(files);
  const selectedPath = selected?.path;

  const prevPathRef = useRef(selectedPath);
  useEffect(() => {
    if (prevPathRef.current === selectedPath) return;
    prevPathRef.current = selectedPath;
    if (docScroll.current !== null) docScroll.current.scrollTop = 0;
  }, [selectedPath]);

  useEffect(() => {
    if (!open || !focusFilesOnOpen.current) return;
    focusFilesOnOpen.current = false;
    const frame = requestAnimationFrame(() => {
      const pane = filesPane.current;
      const target =
        pane?.querySelector<HTMLElement>('[aria-current="page"]') ??
        pane?.querySelector<HTMLElement>('[role="treeitem"]') ??
        pane?.querySelector<HTMLElement>('[role="tree"]');
      target?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);

  if (selected === undefined) {
    return (
      <EmptyState
        variant="idle"
        scale="panel"
        icon={<FileCode aria-hidden="true" />}
        title="此插件没有可预览文件"
      />
    );
  }

  const toggleLabel = open ? '收起文件列表' : '展开文件列表';
  const documentPane = (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <div className="max-w-[75ch] shrink-0 ps-4 pb-4">
        <ReaderToolbar
          identity={
            <Breadcrumb aria-label="文件路径">
              <BreadcrumbList size="sm">
                {selected.path.split('/').map((segment, index, segments) => (
                  <Fragment key={segments.slice(0, index + 1).join('/')}>
                    {index > 0 ? <BreadcrumbSeparator /> : null}
                    <BreadcrumbItem className="min-w-0 break-all">
                      {index === segments.length - 1 ? (
                        <BreadcrumbPage className="break-all">{segment}</BreadcrumbPage>
                      ) : (
                        <span className="break-all text-muted-foreground">{segment}</span>
                      )}
                    </BreadcrumbItem>
                  </Fragment>
                ))}
              </BreadcrumbList>
            </Breadcrumb>
          }
          {...(selected.executable ? { meta: <Badge variant="outline">可执行</Badge> } : {})}
          {...(isPluginMarkdown(selected.path) ? { mode, onModeChange: onSelectMode } : {})}
          copy={{ value: selected.content, label: `复制 ${selected.path}` }}
          actions={
            <Button
              ref={filesButton}
              variant="muted"
              size="icon"
              aria-label={toggleLabel}
              title={toggleLabel}
              aria-expanded={open}
              aria-controls={FILES_PANEL_ID}
              onClick={(event) => {
                if (open) event.currentTarget.focus();
                else focusFilesOnOpen.current = event.detail === 0;
                if (wide) setFilesOpenWide(!open);
                else setFilesOpen(!open);
              }}
            >
              <PanelLeftDashed aria-hidden="true" />
            </Button>
          }
        />
      </div>
      <div
        ref={docScroll}
        data-slot="plugin-content-scroll"
        className="min-h-0 flex-1 overflow-y-auto ps-4 pb-4"
      >
        <div className="flex min-w-0 max-w-[75ch] flex-col gap-4">
          {stale ? (
            <PageNote title="找不到这个文件" description={`插件里没有 ${file}，已显示默认文件。`} />
          ) : null}
          <CodeBlockCopyAllowed.Provider value={false}>
            <PluginDocument file={selected} mode={mode} files={files} onSelectFile={onSelectFile} />
          </CodeBlockCopyAllowed.Provider>
        </div>
      </div>
    </div>
  );

  const fileTree = (
    <PluginFileTree
      files={files}
      selectedPath={selected.path}
      onSelect={(path) => {
        if (!wide) {
          setFilesOpen(false);
          filesButton.current?.focus();
        }
        onSelectFile(path);
      }}
    />
  );

  return wide ? (
    <div className="flex h-full min-h-0 flex-col">
      {!open ? <div id={FILES_PANEL_ID} hidden /> : null}
      <Resizable
        orientation="horizontal"
        autoSaveId="plugin-detail-content"
        className="min-h-0 flex-1"
      >
        {open ? (
          <ResizablePanel
            id="files"
            defaultSize="240px"
            minSize="180px"
            maxSize="360px"
            className="min-h-0"
          >
            <div
              ref={filesPane}
              id={FILES_PANEL_ID}
              className="h-full min-h-0 overflow-y-auto pb-4 pe-4"
            >
              {fileTree}
            </div>
          </ResizablePanel>
        ) : null}
        {open ? <ResizableHandle className="w-px border-r" aria-label="调整文件树宽度" /> : null}
        <ResizablePanel id="document" minSize="320px" className="min-h-0">
          {documentPane}
        </ResizablePanel>
      </Resizable>
    </div>
  ) : (
    <div className="flex h-full min-h-0 flex-col">
      <div ref={filesPane} id={FILES_PANEL_ID} className="shrink-0">
        <Collapsible open={filesOpen} onOpenChange={setFilesOpen}>
          <CollapsibleContent animated>
            <div className="max-h-[40vh] overflow-y-auto border-b py-2">{fileTree}</div>
          </CollapsibleContent>
        </Collapsible>
      </div>
      {documentPane}
    </div>
  );
}
