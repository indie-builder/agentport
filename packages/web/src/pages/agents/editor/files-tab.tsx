import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { FileCode, FileText, History } from 'lucide-react';
import { Fragment } from 'react';
import { CodeBlock } from '../../../components/code-block.js';
import { ErrorState, LoadingState } from '../../../components/states.js';
import { Button } from '../../../components/ui/button.js';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../../components/ui/select.js';
import { cn } from '../../../lib/cn.js';
import type { useAgentFiles } from '../../../lib/queries.js';
import { useOptimisticValue } from '../../../lib/use-optimistic-value.js';
import { FilesPreview } from '../files-preview.js';
import { baseFileEntries, listWorkspaceFiles } from '../shared.js';

export function AgentFilesTab({
  files,
  activeFile,
  onFileChange,
  dirty = false,
  canVersionsRead = false,
  pending = false,
  onOpenHistory,
  readonlyMode = false,
}: {
  files: ReturnType<typeof useAgentFiles>;
  activeFile: string | undefined;
  onFileChange: (file: string) => void;
  dirty?: boolean;
  canVersionsRead?: boolean;
  pending?: boolean;
  onOpenHistory?: () => void;
  readonlyMode?: boolean;
}) {
  const entries = files.data ? listWorkspaceFiles(files.data) : baseFileEntries;
  const resolvedEntry = entries.find((entry) => entry.id === activeFile) ?? entries[0];
  const resolvedId = resolvedEntry?.id;
  const [optimisticFileId, commitFileId] = useOptimisticValue(resolvedId ?? null);
  const setActiveFile = (next: string) => commitFileId(next, () => onFileChange(next));
  const groups = [...new Set(entries.map((entry) => entry.group))];

  if (readonlyMode) {
    if (files.isPending) return <LoadingState rows={4} />;
    if (files.isError)
      return <ErrorState error={files.error} onRetry={() => void files.refetch()} />;
  }

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-[70ch] text-sm text-muted-foreground">
          这里展示只读投影，编辑请到配置、专家记忆或指令。
        </p>
        {canVersionsRead && onOpenHistory ? (
          <Button variant="outline" size="sm" disabled={pending} onClick={onOpenHistory}>
            <History data-icon="inline-start" /> 版本历史
          </Button>
        ) : null}
      </div>
      <div className="grid min-w-0 items-start gap-5 md:grid-cols-[220px_minmax(0,1fr)]">
        <nav
          aria-label={readonlyMode ? '文件与版本' : '工作区文件'}
          className={cn('-mx-2 min-w-0', !readonlyMode && 'hidden md:block')}
        >
          <ul className="flex flex-col gap-0.5">
            {groups.map((group) => (
              <Fragment key={group}>
                <li className="min-w-0">
                  <p className="px-2 pt-1 pb-0.5 text-xs text-muted-foreground">{group}</p>
                </li>
                {entries
                  .filter((entry) => entry.group === group)
                  .map((entry) => (
                    <li key={entry.id} className="min-w-0">
                      <ButtonPrimitive
                        aria-current={resolvedId === entry.id ? 'true' : undefined}
                        onClick={() => setActiveFile(entry.id)}
                        className={cn(
                          'flex w-full items-center rounded-icon px-2 py-1.5 text-sm transition-colors duration-150 ease-out-soft md:text-left',
                          resolvedId === entry.id
                            ? 'bg-selected font-medium text-selected-foreground'
                            : 'text-muted-foreground hover:bg-hover',
                        )}
                      >
                        <span className="inline-flex min-w-0 items-center gap-1.5">
                          {readonlyMode ? null : entry.id === '.mcp.json' ? (
                            <FileCode aria-hidden="true" />
                          ) : (
                            <FileText aria-hidden="true" />
                          )}
                          <span className="truncate" title={entry.path}>
                            {entry.path}
                            {!readonlyMode &&
                            entry.group === '输出风格' &&
                            files.data?.selectedOutputStyle &&
                            entry.id ===
                              `.claude/output-styles/${files.data.selectedOutputStyle}.md`
                              ? ' · 已启用'
                              : ''}
                          </span>
                        </span>
                      </ButtonPrimitive>
                    </li>
                  ))}
              </Fragment>
            ))}
          </ul>
        </nav>
        {!readonlyMode ? (
          <div className="flex min-w-0 flex-col gap-3 md:hidden">
            <Select
              value={optimisticFileId}
              items={entries.map((entry) => ({ value: entry.id, label: entry.path }))}
              onValueChange={(next, details) => {
                if (next === null) details.cancel();
                else setActiveFile(next);
              }}
            >
              <SelectTrigger className="w-full min-w-0" aria-label="当前文件">
                <SelectValue className="truncate" placeholder="选择文件" />
              </SelectTrigger>
              <SelectContent>
                {groups.map((group) => (
                  <SelectGroup key={group}>
                    <SelectGroupLabel>{group}</SelectGroupLabel>
                    {entries
                      .filter((entry) => entry.group === group)
                      .map((entry) => (
                        <SelectItem key={entry.id} value={entry.id}>
                          {entry.path}
                        </SelectItem>
                      ))}
                  </SelectGroup>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : null}
        <div
          id={readonlyMode ? undefined : 'agent-files-detail'}
          className="min-w-0 scroll-mt-4 cds-card-surface rounded-card bg-surface px-6 py-5"
        >
          {readonlyMode ? (
            resolvedEntry ? (
              <CodeBlock code={resolvedEntry.content} lineNumbers />
            ) : null
          ) : (
            <FilesPreview entry={resolvedEntry} dirty={dirty} files={files} />
          )}
        </div>
      </div>
    </div>
  );
}
