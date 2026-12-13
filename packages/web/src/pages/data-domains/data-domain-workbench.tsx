import type { DataDomainDryPlanResult, DataDomainPreviewQueryResult, DataDomainVersion } from '@agentport/shared';
import * as L from 'lucide-react';
import { lazy, Suspense, useMemo, useState } from 'react';

import { CodeBlock } from '../../components/code-block.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { FilterSelect } from '../../components/filter-select.js';
import { PageSection } from '../../components/page.js';
import { SourceEditor } from '../../components/source-editor.js';
import { EmptyState } from '../../components/states.js';
import { BuildStatusLabel, StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import * as C from '../../components/ui/card.js';
import * as Fd from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import * as NI from '../../components/ui/number-input.js';
import { Skeleton } from '../../components/ui/skeleton.js';
import { errorMessage } from '../../lib/api.js';
import { downloadBlob, downloadJson } from '../../lib/browser-files.js';
import { useFormBlocker } from '../../lib/form.js';
import { formatBytes, shortId } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { AsyncGate, byteLen, OptionSelect, SmBtn, versionOptions } from './data-domain-shared.js';
import { sourceLanguageForPath } from './data-domain-tabs.js';

const DataDomainResultView = lazy(() =>
  import('../../components/chat/chat-thread/data-domain-result.js').then((m) => ({ default: m.DataDomainResultView })),
);

const FILE_PRESETS = [
  { path: 'knowledge/rules/business.md', template: '# 业务规则\n\n- 请补充关键业务口径与过滤规则。\n' },
  { path: 'knowledge/sql/example.md', template: '---\nnl: 示例查询问题\n---\n\n```sql\nSELECT 1 AS example;\n```\n' },
  { path: 'knowledge/glossary/terms.md', template: '# 术语表\n\n- **核心指标**：请补充定义。\n' },
  { path: 'knowledge/metrics/kpi.md', template: '# 指标口径\n\n- 请补充计算公式与维度约束。\n' },
] as const;

const GROUPS: readonly [string, string, (p: string) => boolean][] = [
  ['project', '项目配置', (p) => p === 'wren_project.yml'],
  ['models', '模型 (models/)', (p) => p.startsWith('models/')],
  ['relationships', '关系 (relationships)', (p) => p === 'relationships.yml'],
  ['views', '视图 (views/)', (p) => p.startsWith('views/')],
  ['cubes', '指标立方体 (cubes/)', (p) => p.startsWith('cubes/')],
  ['knowledge', '业务语义 (knowledge/)', (p) => p.startsWith('knowledge/')],
  ['other', '其他文件', () => true],
];

function groupWrenFiles(paths: string[]) {
  const buckets = new Map(GROUPS.map(([k]) => [k, [] as string[]]));
  for (const p of paths) buckets.get(GROUPS.find(([, , m]) => m(p))?.[0] ?? 'other')?.push(p);
  return GROUPS.flatMap(([key, label]) => {
    const items = (buckets.get(key) ?? []).sort((a, b) => a.localeCompare(b));
    return items.length > 0 ? [{ key, label, items }] : [];
  });
}

function validateNewPath(raw: string, existing: Record<string, string>): string | null {
  const path = raw.trim();
  if (!path) return '请输入相对文件路径';
  if (/[\0\\]|^\/|\/$/.test(path)) return '路径必须是不以 / 开头或结尾的相对路径';
  const parts = path.split('/');
  if (parts.some((s) => !s || s === '.' || s === '..')) return '路径不能包含空段、. 或 ..';
  if (parts.at(-1) === '.env' || parts.at(-1) === 'profiles.yml') return '不能添加凭据文件';
  return Object.hasOwn(existing, path) ? `文件「${path}」已存在` : null;
}

const StructuredErrorAlert = (p: {
  title: string;
  error: string;
  code?: string | undefined;
  phase?: string | null | undefined;
}) => (
  <div role="alert" className="flex min-w-0 flex-col gap-1.5 rounded-item bg-danger-soft p-3 text-sm text-danger">
    <div className="flex flex-wrap items-center gap-2">
      <span className="font-medium">{p.title}</span>
      {p.code && <StatusBadge tone="danger">{p.code}</StatusBadge>}
      {p.phase && <StatusBadge tone="outline">{p.phase}</StatusBadge>}
    </div>
    <p className="min-w-0 break-words whitespace-pre-wrap">{p.error}</p>
  </div>
);

export function SemanticFilesWorkbench(p: {
  domainId: string;
  domainSlug: string;
  versions: DataDomainVersion[];
  onlineVersionId: string | null;
  selectedVersionId: string;
  onSelectVersion: (versionId: string) => void;
  canBuild: boolean;
}) {
  const versionDetail = Q.useDataDomainVersion(p.domainId, p.selectedVersionId);
  const createVersion = Q.useCreateDataDomainVersion();
  const [edits, setEdits] = useState<{ versionId: string; files: Record<string, string> } | null>(null);
  const [selectedPath, setSelectedPath] = useState('wren_project.yml');
  const [adding, setAdding] = useState(false);
  const [newPath, setNewPath] = useState('');
  const [addErr, setAddErr] = useState<string | null>(null);
  const [saveErr, setSaveErr] = useState<string | null>(null);

  const isDirty = edits !== null && edits.versionId === p.selectedVersionId;
  const files = useMemo(
    () => (isDirty ? edits.files : (versionDetail.data?.projectFiles ?? {})),
    [isDirty, edits, versionDetail.data?.projectFiles],
  );
  const fileGroups = useMemo(() => groupWrenFiles(Object.keys(files)), [files]);
  const allSortedPaths = useMemo(() => fileGroups.flatMap((g) => g.items), [fileGroups]);
  const activePath = Object.hasOwn(files, selectedPath)
    ? selectedPath
    : Object.hasOwn(files, 'wren_project.yml')
      ? 'wren_project.yml'
      : (allSortedPaths[0] ?? '');

  const blocker = useFormBlocker(isDirty, createVersion.isPending, { ignoreSamePath: true });
  const versionOpts = useMemo(() => versionOptions(p.versions, p.onlineVersionId), [p.versions, p.onlineVersionId]);
  const selectedMeta = p.versions.find((v) => v.id === p.selectedVersionId);
  const mdlManifest = versionDetail.data?.mdlManifest ?? null;

  const updateFiles = (fn: (cur: Record<string, string>) => Record<string, string>) => {
    setSaveErr(null);
    setEdits((prev) => ({
      versionId: p.selectedVersionId,
      files: fn(prev?.versionId === p.selectedVersionId ? prev.files : (versionDetail.data?.projectFiles ?? {})),
    }));
  };

  const confirmAddFile = (pathArg?: string, tpl?: string) => {
    const candidate = (pathArg ?? newPath).trim();
    const err = validateNewPath(candidate, files);
    if (err) return setAddErr(err);
    updateFiles((cur) => ({
      ...cur,
      [candidate]: tpl ?? FILE_PRESETS.find((f) => f.path === candidate)?.template ?? '',
    }));
    setSelectedPath(candidate);
    setAdding(false);
    setNewPath('');
    setAddErr(null);
  };

  const handleSaveBuild = async () => {
    if (!p.canBuild || Object.keys(files).length === 0) return;
    setSaveErr(null);
    try {
      const created = await createVersion.mutateAsync({ id: p.domainId, projectFiles: files });
      setEdits(null);
      blocker.reset?.();
      p.onSelectVersion(created.id);
      toastSuccess('已保存并提交新版本构建');
    } catch (err) {
      setSaveErr(errorMessage(err));
    }
  };

  return (
    <PageSection
      title="语义建模工作台"
      description="浏览、编辑版本语义文件并导出项目或 MDL 清单。"
      actions={
        p.versions.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <FilterSelect
              value={p.selectedVersionId}
              options={versionOpts}
              label="选择工作台版本"
              className="w-60"
              onValueChange={(v) => {
                if (v === p.selectedVersionId) return;
                setSaveErr(null);
                setAdding(false);
                setAddErr(null);
                p.onSelectVersion(v);
              }}
            />
            <SmBtn
              disabled={!versionDetail.data || Object.keys(files).length === 0}
              onClick={() => downloadJson(files, `${p.domainSlug}-${shortId(p.selectedVersionId)}-project.json`)}
            >
              <L.Download data-icon="inline-start" aria-hidden="true" /> 导出项目 JSON
            </SmBtn>
            {mdlManifest !== null && (
              <SmBtn
                onClick={() =>
                  downloadBlob(
                    new Blob([mdlManifest], { type: 'application/json' }),
                    `${p.domainSlug}-${shortId(p.selectedVersionId)}-mdl.json`,
                  )
                }
              >
                <L.Download data-icon="inline-start" aria-hidden="true" /> 导出 mdl.json
              </SmBtn>
            )}
          </div>
        )
      }
    >
      {p.versions.length === 0 ? (
        <EmptyState
          variant="idle"
          scale="section"
          icon={<L.FolderCode aria-hidden="true" />}
          title="构建首个版本后启用工作台"
          description="导入项目文件或从数据库生成 MDL 后，可在此浏览与编辑语义模型。"
        />
      ) : (
        <AsyncGate q={versionDetail} rows={4}>
          {() => (
            <C.Card hover="static" className="min-w-0">
              <C.CardHeader bordered className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <C.CardTitle className="font-mono text-sm">版本 {shortId(p.selectedVersionId)}</C.CardTitle>
                  {selectedMeta && <BuildStatusLabel status={selectedMeta.status} />}
                  {isDirty && <StatusBadge tone="warn">有未保存修改</StatusBadge>}
                </div>
                {p.canBuild && (
                  <div className="flex flex-wrap items-center gap-2">
                    {isDirty && (
                      <SmBtn
                        disabled={createVersion.isPending}
                        onClick={() => {
                          setEdits(null);
                          setSaveErr(null);
                        }}
                      >
                        重置更改
                      </SmBtn>
                    )}
                    <SmBtn
                      variant="default"
                      type="button"
                      disabled={createVersion.isPending || Object.keys(files).length === 0}
                      aria-busy={createVersion.isPending}
                      onClick={() => void handleSaveBuild()}
                    >
                      <L.Hammer data-icon="inline-start" aria-hidden="true" />
                      {createVersion.isPending ? '提交中…' : '保存并构建新版本'}
                    </SmBtn>
                  </div>
                )}
              </C.CardHeader>
              <C.CardContent className="flex min-w-0 flex-col gap-3">
                {saveErr && (
                  <p role="alert" className="text-sm text-danger">
                    {saveErr}
                  </p>
                )}
                <div className="grid min-w-0 gap-4 lg:grid-cols-[260px_minmax(0,1fr)]">
                  <div className="flex min-w-0 flex-col gap-2 border-b pb-3 lg:border-r lg:border-b-0 lg:pr-4 lg:pb-0">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-muted-foreground">
                        项目文件 ({allSortedPaths.length})
                      </span>
                      {p.canBuild && (
                        <SmBtn
                          variant="ghost"
                          disabled={createVersion.isPending}
                          onClick={() => {
                            setAdding((v) => !v);
                            setAddErr(null);
                          }}
                        >
                          <L.Plus data-icon="inline-start" aria-hidden="true" /> 新建文件
                        </SmBtn>
                      )}
                    </div>
                    {adding && p.canBuild && (
                      <div className="flex flex-col gap-2 rounded-item bg-sunken p-2.5">
                        <Input
                          value={newPath}
                          onChange={(e) => {
                            setNewPath(e.target.value);
                            setAddErr(null);
                          }}
                          onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), confirmAddFile())}
                          aria-label="新文件路径"
                          placeholder="knowledge/rules/business.md"
                          className="font-mono text-xs"
                        />
                        <div className="flex flex-wrap gap-1">
                          {FILE_PRESETS.filter((pr) => !Object.hasOwn(files, pr.path)).map((pr) => (
                            <SmBtn key={pr.path} variant="ghost" onClick={() => confirmAddFile(pr.path, pr.template)}>
                              {pr.path.replace('knowledge/', '')}
                            </SmBtn>
                          ))}
                        </div>
                        {addErr && (
                          <p role="alert" className="text-xs text-danger">
                            {addErr}
                          </p>
                        )}
                        <div className="flex justify-end gap-1.5">
                          <SmBtn variant="ghost" onClick={() => setAdding(false)}>
                            取消
                          </SmBtn>
                          <SmBtn onClick={() => confirmAddFile()}>添加</SmBtn>
                        </div>
                      </div>
                    )}
                    {allSortedPaths.length === 0 ? (
                      <p className="py-4 text-xs text-muted-foreground">该版本没有项目文件。</p>
                    ) : (
                      <div
                        role="listbox"
                        aria-label="语义项目文件"
                        className="flex max-h-96 flex-col gap-3 overflow-y-auto"
                      >
                        {fileGroups.map((grp) => (
                          <div key={grp.key} className="flex flex-col gap-0.5">
                            <span className="px-2 text-2xs font-medium text-muted-foreground">{grp.label}</span>
                            {grp.items.map((path) => (
                              <SmBtn
                                key={path}
                                type="button"
                                role="option"
                                aria-selected={path === activePath}
                                variant={path === activePath ? 'secondary' : 'ghost'}
                                onClick={() => setSelectedPath(path)}
                                className="justify-start"
                              >
                                <span className="min-w-0 flex-1 truncate text-left font-mono text-xs" title={path}>
                                  {path}
                                </span>
                              </SmBtn>
                            ))}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="flex min-w-0 flex-col gap-2">
                    {activePath ? (
                      <>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <code className="min-w-0 truncate font-mono text-xs font-medium text-fg" title={activePath}>
                              {activePath}
                            </code>
                            <span className="shrink-0 text-xs text-muted-foreground">
                              {formatBytes(byteLen(files[activePath] ?? ''))}
                            </span>
                          </div>
                          {p.canBuild && activePath !== 'wren_project.yml' && (
                            <SmBtn
                              variant="destructive"
                              disabled={createVersion.isPending}
                              onClick={() =>
                                updateFiles((cur) =>
                                  Object.fromEntries(Object.entries(cur).filter(([k]) => k !== activePath)),
                                )
                              }
                            >
                              <L.Trash2 data-icon="inline-start" aria-hidden="true" /> 删除文件
                            </SmBtn>
                          )}
                        </div>
                        <SourceEditor
                          aria-label={`编辑文件 ${activePath}`}
                          value={files[activePath] ?? ''}
                          readOnly={!p.canBuild}
                          disabled={createVersion.isPending}
                          language={sourceLanguageForPath(activePath)}
                          onChange={(val) => updateFiles((cur) => ({ ...cur, [activePath]: val }))}
                          className="min-h-80 text-xs leading-5"
                        />
                      </>
                    ) : (
                      <p className="py-8 text-center text-sm text-muted-foreground">请选择左侧文件进行查看或编辑。</p>
                    )}
                  </div>
                </div>
              </C.CardContent>
            </C.Card>
          )}
        </AsyncGate>
      )}
      <ConfirmDialog
        open={blocker.status === 'blocked'}
        onClose={() => blocker.reset?.()}
        title="放弃语义文件更改？"
        description={
          createVersion.isPending ? '正在提交新版本构建，请等待完成。' : '离开后在工作台中未提交的文件修改会丢失。'
        }
        confirmLabel="放弃并离开"
        confirmDisabled={createVersion.isPending}
        onConfirm={async () => blocker.proceed()}
      />
    </PageSection>
  );
}

export function SqlPlaygroundCard(p: {
  domainId: string;
  readyVersions: DataDomainVersion[];
  onlineVersionId: string | null;
  canBuild: boolean;
  canUpdate: boolean;
}) {
  const [identities, dryPlan, previewQuery] = [
    Q.useDataDomainIdentities(p.domainId),
    Q.useDryPlanDataDomain(p.domainId),
    Q.usePreviewDataDomainQuery(p.domainId),
  ];
  const defaultReadyId = p.readyVersions.find((v) => v.id === p.onlineVersionId)?.id ?? p.readyVersions[0]?.id ?? '';
  const [pickedVersionId, setPickedVersionId] = useState(defaultReadyId);
  const activeVersionId = p.readyVersions.some((v) => v.id === pickedVersionId) ? pickedVersionId : defaultReadyId;
  const [sql, setSql] = useState('');
  const [businessId, setBusinessId] = useState('__none__');
  const [maxRows, setMaxRows] = useState(100);
  const [dryPlanRes, setDryPlanRes] = useState<DataDomainDryPlanResult | { error: string } | null>(null);
  const [previewRes, setPreviewRes] = useState<
    (DataDomainPreviewQueryResult & { sql: string; seq: number }) | { error: string } | null
  >(null);
  const [seq, setSeq] = useState(0);

  const versionOpts = useMemo(
    () => versionOptions(p.readyVersions, p.onlineVersionId),
    [p.readyVersions, p.onlineVersionId],
  );
  const identityOpts = useMemo(
    () => [
      { value: '__none__', label: '不指定身份' },
      ...(identities.data ?? []).map((i) => ({ value: i.businessId, label: i.businessId })),
    ],
    [identities.data],
  );
  const running = dryPlan.isPending || previewQuery.isPending;
  const trimmedSql = sql.trim();
  const sim = p.canUpdate && businessId !== '__none__' ? { businessId } : {};

  const runDryPlan = async () => {
    if (!activeVersionId || !trimmedSql) return;
    setDryPlanRes(null);
    try {
      setDryPlanRes(await dryPlan.mutateAsync({ versionId: activeVersionId, sql: trimmedSql, ...sim }));
    } catch (err) {
      setDryPlanRes({ error: errorMessage(err) });
    }
  };

  const runPreview = async () => {
    if (!activeVersionId || !trimmedSql || !p.canBuild) return;
    setPreviewRes(null);
    const nextSeq = seq + 1;
    setSeq(nextSeq);
    try {
      const data = await previewQuery.mutateAsync({
        versionId: activeVersionId,
        sql: trimmedSql,
        maxRows: Math.min(500, Math.max(1, Math.round(maxRows || 100))),
        ...sim,
      });
      setPreviewRes({ ...data, sql: trimmedSql, seq: nextSeq });
    } catch (err) {
      setPreviewRes({ error: errorMessage(err) });
    }
  };

  return (
    <PageSection title="SQL 校验与预览演练台" description="针对任意就绪版本执行 Dry-Plan 转译校验或预览查询。">
      {p.readyVersions.length === 0 ? (
        <EmptyState
          variant="idle"
          scale="section"
          icon={<L.Terminal aria-hidden="true" />}
          title="尚无就绪版本"
          description="待至少一个版本构建就绪后，可在此校验 SQL 方言转译与预览结果。"
        />
      ) : (
        <C.Card hover="static" className="min-w-0">
          <C.CardContent className="flex min-w-0 flex-col gap-4">
            <div className="flex flex-wrap items-end gap-3">
              <Fd.Field className="w-60">
                <Fd.FieldLabel htmlFor={`${p.domainId}-pg-ver`}>目标就绪版本</Fd.FieldLabel>
                <OptionSelect
                  id={`${p.domainId}-pg-ver`}
                  value={activeVersionId}
                  options={versionOpts}
                  disabled={running}
                  onValueChange={setPickedVersionId}
                />
              </Fd.Field>
              <Fd.Field className="w-52">
                <Fd.FieldLabel htmlFor={`${p.domainId}-pg-biz`}>身份视角（可选）</Fd.FieldLabel>
                <OptionSelect
                  id={`${p.domainId}-pg-biz`}
                  value={p.canUpdate ? businessId : '__none__'}
                  options={identityOpts}
                  disabled={running || !p.canUpdate}
                  onValueChange={setBusinessId}
                />
              </Fd.Field>
              {p.canBuild && (
                <Fd.Field className="w-36">
                  <Fd.FieldLabel htmlFor={`${p.domainId}-pg-rows`}>最大行数</Fd.FieldLabel>
                  <NI.NumberInput
                    value={maxRows}
                    min={1}
                    max={500}
                    step={10}
                    disabled={running}
                    onValueChange={(v, d) => (d.reason === 'input-commit' ? d.cancel() : setMaxRows(v ?? 100))}
                  >
                    <NI.NumberInputGroup>
                      <NI.NumberInputDecrement />
                      <NI.NumberInputControl id={`${p.domainId}-pg-rows`} inputMode="numeric" />
                      <NI.NumberInputIncrement />
                    </NI.NumberInputGroup>
                  </NI.NumberInput>
                </Fd.Field>
              )}
            </div>

            <Fd.Field>
              <Fd.FieldLabel htmlFor={`${p.domainId}-pg-sql`}>SQL 语句（⌘↵ 运行）</Fd.FieldLabel>
              <SourceEditor
                id={`${p.domainId}-pg-sql`}
                aria-label="SQL 语句"
                value={sql}
                onChange={setSql}
                disabled={running}
                language="text"
                onModEnter={() => {
                  if (running || !trimmedSql) return;
                  if (p.canBuild) void runPreview();
                  else void runDryPlan();
                }}
                className="min-h-32 text-xs leading-5"
              />
            </Fd.Field>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                disabled={running || !trimmedSql}
                aria-busy={dryPlan.isPending}
                onClick={() => void runDryPlan()}
              >
                <L.CheckCircle2 data-icon="inline-start" aria-hidden="true" />
                {dryPlan.isPending ? '校验中…' : p.canBuild ? 'Dry-Plan 校验' : 'Dry-Plan 校验 (⌘↵)'}
              </Button>
              {p.canBuild && (
                <Button
                  type="button"
                  disabled={running || !trimmedSql}
                  aria-busy={previewQuery.isPending}
                  onClick={() => void runPreview()}
                >
                  <L.Play data-icon="inline-start" aria-hidden="true" />
                  {previewQuery.isPending ? '查询中…' : '预览查询 (⌘↵)'}
                </Button>
              )}
            </div>

            {dryPlanRes && (
              <div className="flex min-w-0 flex-col gap-1.5">
                {!('ok' in dryPlanRes) ? (
                  <StructuredErrorAlert title="Dry-Plan 请求失败" error={dryPlanRes.error} />
                ) : dryPlanRes.ok ? (
                  <>
                    <p className="text-xs font-medium text-success">Dry-Plan 校验通过（方言转译 SQL）</p>
                    <CodeBlock code={dryPlanRes.dialectSql ?? ''} maxHeight="12rem" />
                  </>
                ) : (
                  <StructuredErrorAlert
                    title="Dry-Plan 校验未通过"
                    error={dryPlanRes.error ?? '校验失败'}
                    code={dryPlanRes.code}
                    phase={dryPlanRes.phase}
                  />
                )}
              </div>
            )}

            {previewRes && (
              <div className="flex min-w-0 flex-col gap-2">
                {!('ok' in previewRes) ? (
                  <StructuredErrorAlert title="预览查询请求失败" error={previewRes.error} />
                ) : previewRes.ok ? (
                  <Suspense fallback={<Skeleton className="h-24 w-full" />}>
                    <DataDomainResultView
                      key={previewRes.seq}
                      result={{
                        columns: previewRes.columns,
                        rows: previewRes.rows,
                        rowCount: previewRes.rowCount,
                        truncated: previewRes.truncated,
                        sql: previewRes.sql,
                      }}
                    />
                  </Suspense>
                ) : (
                  <StructuredErrorAlert
                    title="预览查询失败"
                    error={previewRes.error}
                    code={previewRes.code}
                    phase={previewRes.phase}
                  />
                )}
              </div>
            )}
          </C.CardContent>
        </C.Card>
      )}
    </PageSection>
  );
}
