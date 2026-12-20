import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import * as L from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

import { BackLink } from '../../components/back-link.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { col, RowActionsMenu, RowActionTrigger, useRowActionsMenu } from '../../components/crud-collection.js';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import { DetailInspector } from '../../components/detail-inspector.js';
import { Page, PageBody, PageHeader, PageSection, PageTopbar } from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
import { ErrorState, LoadingState } from '../../components/states.js';
import { BuildStatusLabel } from '../../components/status-badge.js';
import { Badge } from '../../components/ui/badge.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import * as DM from '../../components/ui/dropdown-menu.js';
import * as Fd from '../../components/ui/field.js';
import { createFileInputController, FileInput, relativePath } from '../../components/ui/file-input.js';
import { defined } from '../../components/ui/part-class.js';
import * as Tb from '../../components/ui/tabs.js';
import { Textarea } from '../../components/ui/textarea.js';
import { can } from '../../lib/access.js';
import type { DataDomain, DataDomainVersion } from '../../lib/api.js';
import { errorMessage } from '../../lib/api.js';
import { useTriggerFocus } from '../../lib/dialog-guard.js';
import { useFormBlocker } from '../../lib/form.js';
import { formatBytes, formatRelative, shortId } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { DataDomainFormDialog } from './data-domain-dialogs.js';
import {
  ApprovalsSection,
  EnrichmentSection,
  IdentitiesSection,
  type PatchSearch,
  QueryLogsSection,
} from './data-domain-sections.js';
import { AsyncGate, byteLen, mono, muted, onlineBadge } from './data-domain-shared.js';
import { DATA_DOMAIN_TABS, type DataDomainTab, resolveDataDomainTab } from './data-domain-tabs.js';
import { SemanticFilesWorkbench, SqlPlaygroundCard } from './data-domain-workbench.js';

const BUILD_ACCEPT = '.json,.yaml,.yml,.txt,.md,.csv,.toml,.sql';
const IGNORED_UPLOAD_DIRS = new Set(['.git', '.wren', 'target', 'node_modules', '__pycache__']);
const ALLOWED_UPLOAD_EXTS = new Set(['.yml', '.yaml', '.sql', '.md', '.json', '.txt', '.csv']);
const BLOCKED_SECRET_NAMES = new Set(['.env', 'profiles.yml']);
const [FILE_MAX, TOTAL_MAX, BODY_MAX] = [512 * 1024, 800 * 1024, 1024 * 1024 - 4 * 1024];
const uploadExt = (p: string) => {
  const n = p.split('/').at(-1) ?? '';
  const d = n.lastIndexOf('.');
  return d >= 0 ? n.slice(d).toLowerCase() : '';
};

export function DataDomainDetailPage() {
  const { dataDomainId } = useParams({ from: '/_shell/data-domains/$dataDomainId' });
  return <DataDomainDetailInner key={dataDomainId} dataDomainId={dataDomainId} />;
}

function DataDomainDetailInner({ dataDomainId }: { dataDomainId: string }) {
  const search = useSearch({ from: '/_shell/data-domains/$dataDomainId' });
  const navigate = useNavigate();
  const me = useQuery(Q.meQuery).data;
  const domain = Q.useDataDomain(dataDomainId);
  const versions = Q.useDataDomainVersions(dataDomainId);
  const selectedVersion = Q.useDataDomainVersion(dataDomainId, search.version ?? '');
  const [publish, remove, createVersion, generateMdl, rebuildVersion, testSaved] = [
    Q.usePublishDataDomain(),
    Q.useDeleteDataDomain(),
    Q.useCreateDataDomainVersion(),
    Q.useGenerateDataDomainMdl(),
    Q.useRebuildDataDomainVersion(dataDomainId),
    Q.useTestSavedDataDomainConnection(dataDomainId),
  ];
  const [canUpdate, canDelete, canBuild, canPublish, canTest, canServers] = [
    can(me, 'data_domains.update'),
    can(me, 'data_domains.delete'),
    can(me, 'data_domains.build'),
    can(me, 'data_domains.publish'),
    can(me, 'data_domains.create'),
    can(me, 'servers.read'),
  ];
  const servers = Q.useServers(canServers);
  const matchedServer = servers.data?.find((s) => s.kind === 'data_domain' && s.config.dataDomainId === dataDomainId);
  Q.useDrainPages(servers, canServers && !matchedServer);
  const backTo = search.backTo ?? '/data-domains';
  const [editing, setEditing] = useState(false);
  const [confirm, setConfirm] = useState<{
    title: string;
    desc: string;
    label?: string;
    tone?: 'danger' | 'default';
    finalFocus: () => HTMLElement | null;
    run: () => Promise<void>;
  } | null>(null);
  const [projectFiles, setProjectFiles] = useState<Record<string, string>>({});
  const [importError, setImportError] = useState<string | null>(null);
  const [skippedCount, setSkippedCount] = useState(0);
  const [reading, setReading] = useState(false);
  const [testSavedRes, setTestSavedRes] = useState<{ ok: boolean; error?: string | undefined } | null>(null);
  const [workbenchVersionId, setWorkbenchVersionId] = useState('');
  const [filesCtrl] = useState(createFileInputController);
  const [dirCtrl] = useState(createFileInputController);
  const editRef = useRef<HTMLButtonElement>(null);
  const [delFocus, verFocus] = [useTriggerFocus(), useTriggerFocus()];
  const [headerMenu, verMenu] = [useRowActionsMenu<DataDomain>(), useRowActionsMenu<DataDomainVersion>()];
  const importPending = reading || createVersion.isPending;
  const importBlocker = useFormBlocker(Object.keys(projectFiles).length > 0, importPending, { ignoreSamePath: true });
  const blockerRef = useRef(importBlocker);
  useEffect(() => {
    blockerRef.current = importBlocker;
  }, [importBlocker]);

  const patchSearch: PatchSearch = (patch) =>
    void navigate({
      to: '/data-domains/$dataDomainId',
      params: { dataDomainId },
      search: { ...search, ...patch },
      replace: true,
    });
  const shownVersions = useMemo(
    () => [...(versions.data ?? [])].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)),
    [versions.data],
  );
  const readyVersions = useMemo(() => shownVersions.filter((v) => v.status === 'ready'), [shownVersions]);

  if (domain.isPending || domain.data === undefined) {
    return (
      <Page>
        <PageTopbar>
          <PageHeader title="数据域" />
        </PageTopbar>
        <PageBody>
          {domain.isPending ? (
            <LoadingState rows={4} />
          ) : (
            <ErrorState error={domain.error} onRetry={() => void domain.refetch()} />
          )}
        </PageBody>
      </Page>
    );
  }

  const current = domain.data;
  const connectorName = matchedServer?.name ?? `dd-${current.slug}`;
  const interacting =
    importPending || generateMdl.isPending || publish.isPending || remove.isPending || rebuildVersion.isPending;
  const defaultWorkbenchVersionId =
    (current.onlineVersionId && shownVersions.some((v) => v.id === current.onlineVersionId)
      ? current.onlineVersionId
      : (readyVersions[0]?.id ?? shownVersions[0]?.id)) ?? '';
  const activeWorkbenchVersionId = shownVersions.some((v) => v.id === workbenchVersionId)
    ? workbenchVersionId
    : defaultWorkbenchVersionId;

  const addFiles = async (files: File[]) => {
    if (files.length === 0) return;
    const raw = files.map((file) => ({ file, path: relativePath(file) }));
    const strip =
      new Set(raw.map(({ path }) => path.split('/')[0] ?? '')).size === 1 &&
      raw.every(({ path }) => path.includes('/'));
    const norm = raw.map(({ file, path }) => ({ file, path: strip ? path.slice(path.indexOf('/') + 1) : path }));
    const kept = norm.filter(({ path }) => !path.split('/').some((seg) => IGNORED_UPLOAD_DIRS.has(seg)));
    const blocked = kept.find(({ path }) => BLOCKED_SECRET_NAMES.has(path.split('/').at(-1) ?? ''));
    if (blocked) return setImportError(`不能导入 ${blocked.path}：凭据文件请留在本地`);
    const entries = kept.filter(({ path }) => ALLOWED_UPLOAD_EXTS.has(uploadExt(path)));
    const skipped = norm.length - entries.length;
    if (entries.length === 0) {
      setSkippedCount((n) => n + skipped);
      return setImportError(`已跳过 ${skipped} 个忽略目录或非支持格式文件，没有可导入的项目文件`);
    }
    const paths = entries.map((e) => e.path);
    const dup = paths.find((pt, i) => paths.indexOf(pt) !== i || Object.hasOwn(projectFiles, pt));
    const big = entries.find(({ file }) => file.size > FILE_MAX);
    const curBytes = Object.values(projectFiles).reduce((t, c) => t + byteLen(c), 0);
    if (dup) return setImportError(`文件重名：${dup}，请重命名后再导入`);
    if (big) return setImportError(`${big.path} 超过单文件 ${formatBytes(FILE_MAX)} 上限`);
    if (curBytes + entries.reduce((t, { file }) => t + file.size, 0) > TOTAL_MAX)
      return setImportError(`待构建文件合计超过 ${formatBytes(TOTAL_MAX)} 上限，请减少文件后重试`);
    setReading(true);
    setImportError(null);
    try {
      const contents = await Promise.all(entries.map(async ({ file, path }) => [path, await file.text()] as const));
      setProjectFiles((prev) => ({ ...prev, ...Object.fromEntries(contents) }));
      setSkippedCount((n) => n + skipped);
    } catch {
      setImportError('读取文件失败，请重试');
    } finally {
      setReading(false);
    }
  };

  const submitBuild = async () => {
    if (Object.keys(projectFiles).length === 0) return;
    if (byteLen(JSON.stringify({ projectFiles })) > BODY_MAX)
      return setImportError(`提交内容超过 ${formatBytes(BODY_MAX)} 上限，请减少文件后重试`);
    setImportError(null);
    try {
      await createVersion.mutateAsync({ id: current.id, projectFiles });
      setProjectFiles({});
      setSkippedCount(0);
      blockerRef.current.reset?.();
      toastSuccess('已提交构建');
    } catch (err) {
      setImportError(errorMessage(err));
    }
  };

  const verIdCell = (v: DataDomainVersion) => (
    <div className="flex items-center gap-2">
      {mono(shortId(v.id))}
      {v.id === current.onlineVersionId && <Badge variant="secondary">在线</Badge>}
    </div>
  );
  const verActCell = (v: DataDomainVersion) => (
    <RowActionTrigger menu={verMenu} row={v} label={`版本 ${shortId(v.id)} 操作`} onTrigger={verFocus.capture} />
  );
  const versionCols: DataColumn<DataDomainVersion>[] = [
    col('id', '版本', verIdCell, { width: 'minmax(140px,1fr)', locked: true }),
    col('status', '状态', (v) => <BuildStatusLabel status={v.status} />, { width: '120px' }),
    col('updatedAt', '更新时间', (v) => muted(formatRelative(v.updatedAt)), { width: '140px' }),
    col('actions', '操作', verActCell, { width: '56px', locked: true, align: 'end' }),
  ];

  const activeTab = resolveDataDomainTab(search);

  return (
    <Page>
      <Tb.Tabs
        value={activeTab}
        onValueChange={(next, d) => {
          d.cancel();
          if (
            next !== activeTab &&
            (next === 'modeling' || next === 'sql' || next === 'approvals' || next === 'versions')
          ) {
            patchSearch({ tab: next as DataDomainTab });
          }
        }}
        className="flex min-h-0 flex-1 flex-col gap-4"
      >
        <PageTopbar>
          <PageHeader
            title={current.name}
            eyebrow={onlineBadge(current.onlineVersionId)}
            leading={<BackLink to={backTo} label={search.backTo ? '返回来源' : '返回数据域列表'} />}
            actions={
              canBuild || canUpdate || canDelete ? (
                <>
                  {canBuild && (
                    <Button
                      variant="outline"
                      disabled={interacting || testSaved.isPending}
                      aria-busy={testSaved.isPending}
                      onClick={() =>
                        testSaved.mutate(undefined, {
                          onSuccess: (r) => {
                            setTestSavedRes(r);
                            if (r.ok) toastSuccess('连接成功');
                            else toastError(new Error(r.error ?? '连接失败'));
                          },
                          onError: (err) => {
                            setTestSavedRes({ ok: false, error: errorMessage(err) });
                            toastError(err);
                          },
                        })
                      }
                    >
                      <L.Plug data-icon="inline-start" aria-hidden="true" />
                      {testSaved.isPending ? '测试中…' : '测试连接'}
                    </Button>
                  )}
                  {canUpdate && (
                    <Button ref={editRef} disabled={interacting} onClick={() => setEditing(true)}>
                      <L.Pencil data-icon="inline-start" aria-hidden="true" /> 编辑
                    </Button>
                  )}
                  {canDelete && (
                    <RowActionTrigger menu={headerMenu} row={current} label="更多操作" onTrigger={delFocus.capture} />
                  )}
                </>
              ) : undefined
            }
          />
          <Tb.TabsList variant="line" aria-label="数据域工作区">
            {DATA_DOMAIN_TABS.map((t) => (
              <Tb.TabsTrigger key={t.id} value={t.id}>
                {t.label}
              </Tb.TabsTrigger>
            ))}
          </Tb.TabsList>
        </PageTopbar>
        <PageBody>
          {domain.isError && <ErrorState error={domain.error} onRetry={() => void domain.refetch()} />}
          {testSavedRes && (
            <p role="status" className={testSavedRes.ok ? 'text-sm text-success' : 'text-sm text-danger'}>
              {testSavedRes.ok ? '连接成功' : `连接失败：${testSavedRes.error ?? '未知错误'}`}
            </p>
          )}

          <Tb.TabsContent value="modeling" className="flex min-w-0 flex-col gap-6">
            <SemanticFilesWorkbench
              domainId={current.id}
              domainSlug={current.slug}
              versions={shownVersions}
              onlineVersionId={current.onlineVersionId}
              selectedVersionId={activeWorkbenchVersionId}
              onSelectVersion={setWorkbenchVersionId}
              canBuild={canBuild}
            />
            <EnrichmentSection id={current.id} readyVersions={readyVersions} canBuild={canBuild} />
          </Tb.TabsContent>

          <Tb.TabsContent value="sql" className="flex min-w-0 flex-col gap-6">
            <SqlPlaygroundCard
              domainId={current.id}
              readyVersions={readyVersions}
              onlineVersionId={current.onlineVersionId}
              canBuild={canBuild}
              canUpdate={canUpdate}
            />
          </Tb.TabsContent>

          <Tb.TabsContent value="approvals" className="flex min-w-0 flex-col gap-6">
            <ApprovalsSection id={current.id} canUpdate={canUpdate} search={search} patch={patchSearch} />
            <QueryLogsSection id={current.id} search={search} patch={patchSearch} />
          </Tb.TabsContent>

          <Tb.TabsContent value="versions" className="flex min-w-0 flex-col gap-6">
            <PageSection title="配置" divided={false}>
              <RecordRows
                rows={[
                  { label: '标识', value: current.slug, mono: true },
                  { label: '数据源', value: current.datasource, mono: true },
                  { label: '查询审批', value: current.queryApprovalMode === 'all' ? '每次查询需审批' : '关闭' },
                  {
                    label: '连接器',
                    value: (
                      <span className="inline-flex flex-wrap items-center justify-end gap-2">
                        {mono(connectorName, 'text-fg')}
                        {canServers && (
                          <Link
                            to="/servers"
                            search={{ q: connectorName, kind: 'data_domain' }}
                            className={buttonVariants({ variant: 'outline', size: 'sm' })}
                          >
                            去连接器查看
                          </Link>
                        )}
                      </span>
                    ),
                  },
                  ...(current.description ? [{ label: '描述', value: current.description }] : []),
                ]}
              />
              <p className="text-sm text-muted-foreground">
                在「专家编辑 → 能力 → 数据域」中选择「{current.name}」，专家即可通过该数据域查询。
              </p>
            </PageSection>

            <PageSection title="版本">
              <AsyncGate
                q={versions}
                count={shownVersions.length}
                empty={{
                  variant: 'stage',
                  icon: <L.Upload aria-hidden="true" />,
                  title: '发布首个构建版本',
                  description: '在下方导入 Wren 项目文件或从数据库生成 MDL 草稿以创建版本。',
                }}
              >
                {() => (
                  <DataTable
                    rows={shownVersions}
                    columns={versionCols}
                    rowKey={(v) => v.id}
                    label="构建版本列表"
                    hideRowCount
                  />
                )}
              </AsyncGate>
            </PageSection>

            {canBuild && (
              <PageSection title="导入 Wren 项目文件并构建">
                <Fd.Field data-disabled={interacting} data-invalid={Boolean(importError)}>
                  <div className="flex flex-wrap items-center gap-2">
                    <FileInput
                      controller={filesCtrl}
                      aria-label="选择 Wren 项目文件"
                      multiple
                      accept={BUILD_ACCEPT}
                      disabled={interacting}
                      className="contents"
                      onValueChange={(fs, d) => {
                        d.cancel();
                        void addFiles(fs);
                      }}
                    />
                    <FileInput
                      controller={dirCtrl}
                      aria-label="选择 Wren 项目文件夹"
                      directory
                      disabled={interacting}
                      className="contents"
                      onValueChange={(fs, d) => {
                        d.cancel();
                        void addFiles(fs);
                      }}
                    />
                    <Button
                      type="button"
                      disabled={interacting || Object.keys(projectFiles).length === 0 || Boolean(importError)}
                      aria-busy={createVersion.isPending}
                      onClick={() => void submitBuild()}
                    >
                      {createVersion.isPending ? '提交中…' : '构建新版本'}
                    </Button>
                    <DM.DropdownMenu>
                      <DM.DropdownMenuTrigger
                        render={
                          <Button
                            type="button"
                            variant="outline"
                            disabled={interacting}
                            aria-busy={generateMdl.isPending}
                          >
                            {generateMdl.isPending ? '提交中…' : '导入项目文件'}
                            <L.ChevronDown data-icon="inline-end" aria-hidden="true" />
                          </Button>
                        }
                      />
                      <DM.DropdownMenuContent align="start" sideOffset={4} className="w-52">
                        <DM.DropdownMenuItem disabled={interacting} onSelect={() => filesCtrl.open()}>
                          <L.Upload aria-hidden="true" /> 选择文件
                        </DM.DropdownMenuItem>
                        <DM.DropdownMenuItem disabled={interacting} onSelect={() => dirCtrl.open()}>
                          <L.FolderOpen aria-hidden="true" /> 选择文件夹
                        </DM.DropdownMenuItem>
                        <DM.DropdownMenuSeparator />
                        <DM.DropdownMenuItem
                          disabled={interacting}
                          onSelect={() =>
                            generateMdl.mutate(current.id, {
                              onSuccess: () => toastSuccess('已提交结构反射，正在生成草稿版本'),
                              onError: toastError,
                            })
                          }
                        >
                          <L.Database aria-hidden="true" /> 从数据库生成 MDL 草稿
                        </DM.DropdownMenuItem>
                      </DM.DropdownMenuContent>
                    </DM.DropdownMenu>
                  </div>
                  <Fd.FieldDescription>
                    多选文件或选择整个项目文件夹；目录层级会保留。单个文件不超过 {formatBytes(FILE_MAX)}，合计不超过{' '}
                    {formatBytes(TOTAL_MAX)}，提交后由构建队列处理。
                  </Fd.FieldDescription>
                </Fd.Field>
                {Object.keys(projectFiles).length > 0 && (
                  <ul aria-label="待构建文件" className="border-t">
                    {Object.entries(projectFiles).map(([name, content]) => (
                      <li key={name} className="flex items-center gap-3 border-b py-1.5 text-sm last:border-b-0">
                        <span className="min-w-0 flex-1 truncate font-mono text-xs" title={name}>
                          {name}
                        </span>
                        <span className="shrink-0 text-xs text-muted-foreground">{formatBytes(byteLen(content))}</span>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`移除 ${name}`}
                          disabled={interacting}
                          onClick={() => {
                            setImportError(null);
                            setProjectFiles((prev) =>
                              Object.fromEntries(Object.entries(prev).filter(([k]) => k !== name)),
                            );
                          }}
                        >
                          <L.X aria-hidden="true" />
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
                {skippedCount > 0 && (
                  <p role="status" className="text-xs text-muted-foreground">
                    已跳过 {skippedCount} 个忽略目录（.git / .wren / target / node_modules /
                    __pycache__）或不支持格式的文件。
                  </p>
                )}
                <Fd.FieldError>{importError}</Fd.FieldError>
              </PageSection>
            )}

            <IdentitiesSection id={current.id} canUpdate={canUpdate} />
          </Tb.TabsContent>
        </PageBody>
      </Tb.Tabs>

      <RowActionsMenu
        menu={headerMenu}
        items={(d) => [
          {
            label: '删除',
            icon: L.Trash2,
            danger: true,
            disabled: interacting,
            onSelect: () =>
              setConfirm({
                title: '删除数据域',
                finalFocus: delFocus.finalFocus,
                desc: `删除「${d.name}」及其全部构建版本记录，此操作不可撤销。`,
                run: async () => {
                  await remove.mutateAsync(d.id);
                  blockerRef.current.reset?.();
                  toastSuccess('已删除数据域');
                  void navigate({ href: backTo, ignoreBlocker: true });
                },
              }),
          },
        ]}
      />
      <RowActionsMenu
        menu={verMenu}
        items={(v) => [
          { label: '查看构建日志', icon: L.ScrollText, onSelect: () => patchSearch({ version: v.id }) },
          canBuild &&
            v.status === 'failed' && {
              label: '重试构建',
              icon: L.RefreshCw,
              disabled: interacting,
              onSelect: () =>
                rebuildVersion.mutate(v.id, {
                  onSuccess: () => toastSuccess('已重新提交构建'),
                  onError: toastError,
                }),
            },
          canPublish &&
            v.status === 'ready' &&
            v.id !== current.onlineVersionId && {
              label: '切换为在线版本',
              icon: L.RotateCcw,
              disabled: interacting,
              separatorBefore: true,
              onSelect: () =>
                setConfirm({
                  title: '切换在线版本',
                  label: '切换',
                  tone: 'default',
                  finalFocus: verFocus.finalFocus,
                  desc: `将在线版本切换为 ${shortId(v.id)}。可用于发布新版本或回退到旧版本，切换后新查询立即使用该版本。`,
                  run: async () => {
                    await publish.mutateAsync({ id: current.id, versionId: v.id });
                    toastSuccess('已切换在线版本');
                  },
                }),
            },
        ]}
      />
      {editing && (
        <DataDomainFormDialog
          domain={current}
          canTest={canTest}
          canTestSaved={canBuild}
          triggerRef={editRef}
          onClose={() => setEditing(false)}
        />
      )}
      <DetailInspector
        item={search.version ?? null}
        onClose={() => patchSearch({ version: undefined })}
        triggerRef={verFocus.ref}
        size="lg"
        title={(vid) => `版本详情 · ${shortId(vid)}`}
      >
        {() => (
          <AsyncGate q={selectedVersion}>
            {(v) => (
              <div className="flex flex-col gap-4">
                <RecordRows
                  rows={[
                    { label: '状态', value: <BuildStatusLabel status={v.status} /> },
                    { label: '版本 ID', value: v.id, mono: true },
                    { label: '更新时间', value: formatRelative(v.updatedAt) },
                  ]}
                />
                <Fd.Field>
                  <Fd.FieldLabel htmlFor="dd-ver-log">构建日志</Fd.FieldLabel>
                  <Textarea
                    id="dd-ver-log"
                    readOnly
                    rows={16}
                    spellCheck={false}
                    value={v.logTail}
                    placeholder={
                      Q.dataDomainBuildShouldPoll([v])
                        ? '构建还没有输出日志'
                        : v.status === 'failed'
                          ? '构建失败，没有输出日志'
                          : '没有日志'
                    }
                    className="min-h-72 font-mono text-xs leading-5"
                  />
                  {v.logTruncated && <p className="text-sm text-muted-foreground">日志已截断，仅保留最近部分。</p>}
                </Fd.Field>
              </div>
            )}
          </AsyncGate>
        )}
      </DetailInspector>
      {confirm && (
        <ConfirmDialog
          open
          title={confirm.title}
          description={confirm.desc}
          onClose={() => setConfirm(null)}
          finalFocus={confirm.finalFocus}
          onConfirm={confirm.run}
          {...defined({ confirmLabel: confirm.label, tone: confirm.tone })}
        />
      )}
      <ConfirmDialog
        open={importBlocker.status === 'blocked'}
        onClose={() => importBlocker.reset?.()}
        title="放弃待构建文件？"
        description={importPending ? '正在读取或提交文件，请等待完成。' : '离开后已选文件会丢失。'}
        confirmLabel="放弃并离开"
        confirmDisabled={importPending}
        onConfirm={async () => importBlocker.proceed()}
      />
    </Page>
  );
}
