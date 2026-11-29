import { Database, RotateCcw, Upload, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { PageSection } from '../../components/page.js';
import { BuildStatusLabel } from '../../components/status-badge.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { Field, FieldDescription, FieldError } from '../../components/ui/field.js';
import { FileInput, FileInputTrigger, relativePath } from '../../components/ui/file-input.js';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../../components/ui/table.js';
import type { DataDomain, DataDomainVersion } from '../../lib/api.js';
import { errorMessage } from '../../lib/api.js';
import { useFormBlocker } from '../../lib/form.js';
import { formatBytes, formatRelative, shortId } from '../../lib/format.js';
import {
  useCreateDataDomainVersion,
  useGenerateDataDomainMdl,
  usePublishDataDomain,
} from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { DataDomainVersionDialog } from './data-domain-version-dialog.js';

const buildFileAccept = '.json,.yaml,.yml,.txt,.md,.csv,.toml,.sql';
const importFileMaxBytes = 512 * 1024;
const importTotalMaxBytes = 800 * 1024;
const importBodyMaxBytes = 1024 * 1024 - 4 * 1024;

export function DataDomainVersionsSection({
  domain,
  versions,
  versionsPending,
  versionsError,
  onRetryVersions,
  selectedVersionId,
  onSelectVersion,
  canBuild,
  canPublish,
  parentBusy,
  onBusyChange,
}: {
  domain: DataDomain;
  versions: DataDomainVersion[];
  versionsPending: boolean;
  versionsError: unknown;
  onRetryVersions: () => void;
  selectedVersionId: string | undefined;
  onSelectVersion: (versionId: string | undefined) => void;
  canBuild: boolean;
  canPublish: boolean;
  parentBusy: boolean;
  onBusyChange: (busy: boolean) => void;
}) {
  const publish = usePublishDataDomain();
  const createVersion = useCreateDataDomainVersion();
  const generateMdl = useGenerateDataDomainMdl();
  const [publishing, setPublishing] = useState<DataDomainVersion | null>(null);
  const [projectFiles, setProjectFiles] = useState<Record<string, string>>({});
  const [importError, setImportError] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [loadedDomainId, setLoadedDomainId] = useState(domain.id);
  if (loadedDomainId !== domain.id) {
    setLoadedDomainId(domain.id);
    setProjectFiles({});
    setImportError(null);
    setReading(false);
  }
  const logTriggerRef = useRef<HTMLElement | null>(null);
  const publishTriggerRef = useRef<HTMLElement | null>(null);

  const importDirty = Object.keys(projectFiles).length > 0;
  const building = reading || createVersion.isPending;
  const localBusy = building || generateMdl.isPending || publish.isPending;
  const interacting = parentBusy || localBusy;

  useEffect(() => {
    onBusyChange(localBusy);
  }, [localBusy, onBusyChange]);

  const importBlocker = useFormBlocker(importDirty, building, { ignoreSamePath: true });
  const blockerRef = useRef(importBlocker);
  useEffect(() => {
    blockerRef.current = importBlocker;
  }, [importBlocker]);

  const addFiles = async (files: File[]): Promise<void> => {
    if (files.length === 0) return;
    const withPaths = files.map((file) => ({ file, path: relativePath(file) }));
    const roots = new Set(withPaths.map(({ path }) => path.split('/')[0] ?? ''));
    const stripRoot = roots.size === 1 && withPaths.every(({ path }) => path.includes('/'));
    const entries = withPaths.map(({ file, path }) => ({
      file,
      path: stripRoot ? path.slice(path.indexOf('/') + 1) : path,
    }));
    const blocked = entries.find(({ path }) => {
      const name = path.split('/').at(-1);
      return name === '.env' || name === 'profiles.yml';
    });
    if (blocked) {
      setImportError(`不能导入 ${blocked.path}：凭据文件请留在本地`);
      return;
    }
    const paths = entries.map((entry) => entry.path);
    const duplicate = paths.find(
      (path, index) => paths.indexOf(path) !== index || Object.hasOwn(projectFiles, path),
    );
    if (duplicate) {
      setImportError(`文件重名：${duplicate}，请重命名后再导入`);
      return;
    }
    const oversized = entries.find(({ file }) => file.size > importFileMaxBytes);
    if (oversized) {
      setImportError(`${oversized.path} 超过单文件 ${formatBytes(importFileMaxBytes)} 上限`);
      return;
    }
    const existingBytes = Object.values(projectFiles).reduce(
      (total, content) => total + new TextEncoder().encode(content).length,
      0,
    );
    const addedBytes = entries.reduce((total, { file }) => total + file.size, 0);
    if (existingBytes + addedBytes > importTotalMaxBytes) {
      setImportError(
        `待构建文件合计超过 ${formatBytes(importTotalMaxBytes)} 上限，请减少文件后重试`,
      );
      return;
    }
    setReading(true);
    setImportError(null);
    try {
      const contents = await Promise.all(
        entries.map(async ({ file, path }) => [path, await file.text()] as const),
      );
      setProjectFiles((values) => ({ ...values, ...Object.fromEntries(contents) }));
    } catch {
      setImportError('读取文件失败，请重试');
    } finally {
      setReading(false);
    }
  };

  const removeFile = (name: string): void => {
    setImportError(null);
    setProjectFiles((values) =>
      Object.fromEntries(Object.entries(values).filter(([key]) => key !== name)),
    );
  };

  const submitBuild = async (): Promise<void> => {
    if (Object.keys(projectFiles).length === 0) return;
    if (new TextEncoder().encode(JSON.stringify({ projectFiles })).length > importBodyMaxBytes) {
      setImportError(`提交内容超过 ${formatBytes(importBodyMaxBytes)} 上限，请减少文件后重试`);
      return;
    }
    setImportError(null);
    try {
      await createVersion.mutateAsync({ id: domain.id, projectFiles });
      setProjectFiles({});
      blockerRef.current.reset?.();
      toastSuccess('已提交构建');
    } catch (error) {
      setImportError(errorMessage(error));
    }
  };

  return (
    <>
      <PageSection title="版本">
        <ListStateBoundary
          isLoading={versionsPending}
          error={versionsError}
          onRetry={onRetryVersions}
          loadingRows={3}
          isEmpty={versions.length === 0}
          empty={{
            icon: <Upload aria-hidden="true" />,
            title: '发布首个构建版本',
            description: '在下方导入 Wren 项目文件或从数据库生成 MDL 草稿以创建版本。',
          }}
        >
          <Table aria-label="构建版本列表">
            <TableHeader>
              <TableRow>
                <TableHead>版本</TableHead>
                <TableHead>状态</TableHead>
                <TableHead>更新时间</TableHead>
                <TableHead className="text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {versions.map((version) => {
                const online = version.id === domain.onlineVersionId;
                return (
                  <TableRow key={version.id}>
                    <TableCell>
                      <div className="flex items-center gap-2">
                        <code className="font-mono text-xs text-muted-foreground">
                          {shortId(version.id)}
                        </code>
                        {online ? <Badge variant="secondary">在线</Badge> : null}
                      </div>
                    </TableCell>
                    <TableCell>
                      <BuildStatusLabel status={version.status} />
                    </TableCell>
                    <TableCell className="text-muted-foreground">
                      {formatRelative(version.updatedAt)}
                    </TableCell>
                    <TableCell>
                      <div className="flex justify-end gap-2">
                        <Button
                          variant="outline"
                          size="sm"
                          aria-label={`查看版本 ${shortId(version.id)} 的构建日志`}
                          onClick={(event) => {
                            logTriggerRef.current = event.currentTarget;
                            onSelectVersion(version.id);
                          }}
                        >
                          日志
                        </Button>
                        {canPublish && version.status === 'ready' && !online ? (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={interacting}
                            title="切换为在线版本（用于发布/回退）"
                            aria-label="切换为在线版本（用于发布/回退）"
                            onClick={(event) => {
                              publishTriggerRef.current = event.currentTarget;
                              setPublishing(version);
                            }}
                          >
                            <RotateCcw data-icon="inline-start" /> 切换为在线版本
                          </Button>
                        ) : null}
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </ListStateBoundary>
      </PageSection>

      {canBuild ? (
        <PageSection title="导入 Wren 项目文件并构建">
          <Field data-disabled={interacting} data-invalid={Boolean(importError)}>
            <div className="flex flex-wrap items-center gap-2">
              <FileInput
                multiple
                accept={buildFileAccept}
                disabled={interacting}
                className="contents"
                onValueChange={(files, details) => {
                  details.cancel();
                  void addFiles(files);
                }}
              >
                <FileInputTrigger id={`${domain.id}-project-files`} variant="outline">
                  <Upload data-icon="inline-start" /> 选择文件
                </FileInputTrigger>
              </FileInput>
              <FileInput
                directory
                disabled={interacting}
                className="contents"
                onValueChange={(files, details) => {
                  details.cancel();
                  void addFiles(files);
                }}
              >
                <FileInputTrigger id={`${domain.id}-project-directory`} variant="outline">
                  选择文件夹
                </FileInputTrigger>
              </FileInput>
              <Button
                type="button"
                disabled={
                  interacting || Object.keys(projectFiles).length === 0 || importError !== null
                }
                aria-busy={createVersion.isPending}
                onClick={() => void submitBuild()}
              >
                {createVersion.isPending ? '提交中…' : '构建新版本'}
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={interacting}
                aria-busy={generateMdl.isPending}
                onClick={() =>
                  generateMdl.mutate(domain.id, {
                    onSuccess: () => toastSuccess('已提交结构反射，正在生成草稿版本'),
                    onError: toastError,
                  })
                }
              >
                <Database data-icon="inline-start" />{' '}
                {generateMdl.isPending ? '提交中…' : '从数据库生成 MDL 草稿'}
              </Button>
            </div>
            <FieldDescription>
              多选文件或选择整个项目文件夹；目录层级会保留。单个文件不超过{' '}
              {formatBytes(importFileMaxBytes)}，合计不超过 {formatBytes(importTotalMaxBytes)}
              ，提交后由构建队列处理。
            </FieldDescription>
          </Field>
          {Object.keys(projectFiles).length > 0 ? (
            <ul aria-label="待构建文件" className="border-t">
              {Object.entries(projectFiles).map(([name, content]) => (
                <li
                  key={name}
                  className="flex items-center gap-3 border-b py-1.5 text-sm last:border-b-0"
                >
                  <span className="min-w-0 flex-1 truncate font-mono text-xs" title={name}>
                    {name}
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {formatBytes(new TextEncoder().encode(content).length)}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`移除 ${name}`}
                    disabled={interacting}
                    onClick={() => removeFile(name)}
                  >
                    <X />
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
          <FieldError>{importError}</FieldError>
        </PageSection>
      ) : null}

      {selectedVersionId ? (
        <DataDomainVersionDialog
          domainId={domain.id}
          versionId={selectedVersionId}
          finalFocus={() => (logTriggerRef.current?.isConnected ? logTriggerRef.current : null)}
          onClose={() => onSelectVersion(undefined)}
        />
      ) : null}

      {publishing ? (
        <ConfirmDialog
          open
          title="切换在线版本"
          description={`将在线版本切换为 ${shortId(publishing.id)}。可用于发布新版本或回退到旧版本，切换后新查询立即使用该版本。`}
          confirmLabel="切换"
          tone="default"
          onClose={() => setPublishing(null)}
          onConfirm={async () => {
            await publish.mutateAsync({ id: domain.id, versionId: publishing.id });
            toastSuccess('已切换在线版本');
          }}
          finalFocus={() =>
            publishTriggerRef.current?.isConnected ? publishTriggerRef.current : null
          }
        />
      ) : null}

      <ConfirmDialog
        open={importBlocker.status === 'blocked'}
        onClose={() => importBlocker.reset?.()}
        title="放弃待构建文件？"
        description={building ? '正在读取或提交文件，请等待完成。' : '离开后已选文件会丢失。'}
        confirmLabel="放弃并离开"
        confirmDisabled={building}
        onConfirm={async () => importBlocker.proceed()}
      />
    </>
  );
}
