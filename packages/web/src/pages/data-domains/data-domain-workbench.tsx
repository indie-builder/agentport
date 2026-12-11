import {
  type DataDomainDryPlanResult,
  type DataDomainPreviewQueryResult,
  type DataDomainVersion,
} from '@agentport/shared';
import * as L from 'lucide-react';
import { lazy, Suspense, useMemo, useState } from 'react';

import { CodeBlock } from '../../components/code-block.js';
import * as P from '../../components/page.js';
import * as St from '../../components/states.js';
import { BuildStatusLabel, StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import * as C from '../../components/ui/card.js';
import * as Fd from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import {
  NumberInput,
  NumberInputControl,
  NumberInputDecrement,
  NumberInputGroup,
  NumberInputIncrement,
} from '../../components/ui/number-input.js';
import * as Sel from '../../components/ui/select.js';
import { Skeleton } from '../../components/ui/skeleton.js';
import { Textarea } from '../../components/ui/textarea.js';
import { errorMessage } from '../../lib/api.js';
import { downloadBlob, downloadJson } from '../../lib/browser-files.js';
import { useFormBlocker } from '../../lib/form.js';
import { formatBytes as fB, formatRelative as fRel, shortId as sId } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { BlockerConfirm } from './data-domain-sections.js';
import { SmBtn } from './data-domain-shared.js';

const DataDomainResultView = lazy(() =>
  import('../../components/chat/chat-thread/data-domain-result.js').then((m) => ({
    default: m.DataDomainResultView,
  })),
);

const FILE_PRESETS = [
  { path: 'knowledge/rules/business.md', template: '# 业务规则\n\n- 请补充关键业务口径与过滤规则。\n' },
  {
    path: 'knowledge/sql/example.md',
    template: '---\nnl: 示例查询问题\n---\n\n```sql\nSELECT 1 AS example;\n```\n',
  },
  { path: 'knowledge/glossary/terms.md', template: '# 术语表\n\n- **核心指标**：请补充定义。\n' },
  { path: 'knowledge/metrics/kpi.md', template: '# 指标口径\n\n- 请补充计算公式与维度约束。\n' },
] as const;

const GROUP_ORDER = [
  ['project', '项目配置'],
  ['models', '模型 (models/)'],
  ['relationships', '关系 (relationships)'],
  ['views', '视图 (views/)'],
  ['cubes', '指标立方体 (cubes/)'],
  ['knowledge', '业务语义 (knowledge/)'],
  ['other', '其他文件'],
] as const;

function fileGroupKey(path: string): (typeof GROUP_ORDER)[number][0] {
  if (path === 'wren_project.yml') return 'project';
  if (path.startsWith('models/')) return 'models';
  if (path === 'relationships.yml') return 'relationships';
  if (path.startsWith('views/')) return 'views';
  if (path.startsWith('cubes/')) return 'cubes';
  if (path.startsWith('knowledge/')) return 'knowledge';
  return 'other';
}

function groupWrenFiles(paths: string[]) {
  const buckets = new Map<string, string[]>();
  for (const [k] of GROUP_ORDER) buckets.set(k, []);
  for (const path of paths) buckets.get(fileGroupKey(path))?.push(path);
  return GROUP_ORDER.flatMap(([key, label]) => {
    const items = (buckets.get(key) ?? []).sort((a, b) => a.localeCompare(b));
    return items.length > 0 ? [{ key, label, items }] : [];
  });
}

function validateNewPath(raw: string, existing: Record<string, string>): string | null {
  const path = raw.trim();
  if (!path) return '请输入相对文件路径';
  if (path.includes('\0') || path.includes('\\') || path.startsWith('/') || path.endsWith('/')) {
    return '路径必须是不以 / 开头或结尾的相对路径';
  }
  const parts = path.split('/');
  if (parts.some((s) => !s || s === '.' || s === '..')) return '路径不能包含空段、. 或 ..';
  const tail = parts.at(-1) ?? '';
  if (tail === '.env' || tail === 'profiles.yml') return '不能添加凭据文件';
  if (Object.hasOwn(existing, path)) return `文件「${path}」已存在`;
  return null;
}

const byteLen = (s: string) => new TextEncoder().encode(s).length;

function StructuredErrorAlert({
  title,
  error,
  code,
  phase,
}: {
  title: string;
  error: string;
  code?: string | undefined;
  phase?: string | null | undefined;
}) {
  return (
    <div role="alert" className="flex min-w-0 flex-col gap-1.5 rounded-item bg-danger-soft p-3 text-sm text-danger">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{title}</span>
        {code && <StatusBadge tone="danger">{code}</StatusBadge>}
        {phase && <StatusBadge tone="outline">{phase}</StatusBadge>}
      </div>
      <p className="min-w-0 break-words whitespace-pre-wrap">{error}</p>
    </div>
  );
}

export function SemanticFilesWorkbench({
  domainId,
  domainSlug,
  versions,
  onlineVersionId,
  selectedVersionId,
  onSelectVersion,
  canBuild,
}: {
  domainId: string;
  domainSlug: string;
  versions: DataDomainVersion[];
  onlineVersionId: string | null;
  selectedVersionId: string;
  onSelectVersion: (versionId: string) => void;
  canBuild: boolean;
}) {
  const versionDetail = Q.useDataDomainVersion(domainId, selectedVersionId);
  const createVersion = Q.useCreateDataDomainVersion();
  const [edits, setEdits] = useState<{ versionId: string; files: Record<string, string> } | null>(null);
  const [selectedPath, setSelectedPath] = useState<string>('wren_project.yml');
  const [adding, setAdding] = useState(false);
  const [newPath, setNewPath] = useState('');
  const [addErr, setAddErr] = useState<string | null>(null);
  const [saveErr, setSaveErr] = useState<string | null>(null);

  const isDirty = edits !== null && edits.versionId === selectedVersionId;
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

  const versionOpts = useMemo(
    () =>
      versions.map((v) => ({
        value: v.id,
        label: `${sId(v.id)}${v.id === onlineVersionId ? ' (在线)' : ''} · ${fRel(v.updatedAt)}`,
      })),
    [versions, onlineVersionId],
  );
  const selectedVersionMeta = versions.find((v) => v.id === selectedVersionId);

  const updateFiles = (updater: (cur: Record<string, string>) => Record<string, string>) => {
    setSaveErr(null);
    setEdits((prev) => {
      const base =
        prev !== null && prev.versionId === selectedVersionId ? prev.files : (versionDetail.data?.projectFiles ?? {});
      return { versionId: selectedVersionId, files: updater(base) };
    });
  };

  const confirmAddFile = (pathArg?: string, templateArg?: string) => {
    const candidate = (pathArg ?? newPath).trim();
    const err = validateNewPath(candidate, files);
    if (err) {
      setAddErr(err);
      return;
    }
    const preset = FILE_PRESETS.find((f) => f.path === candidate);
    const initialContent = templateArg ?? preset?.template ?? '';
    updateFiles((cur) => ({ ...cur, [candidate]: initialContent }));
    setSelectedPath(candidate);
    setAdding(false);
    setNewPath('');
    setAddErr(null);
  };

  const handleSaveBuild = async () => {
    if (!canBuild || Object.keys(files).length === 0) return;
    setSaveErr(null);
    try {
      const created = await createVersion.mutateAsync({ id: domainId, projectFiles: files });
      setEdits(null);
      blocker.reset?.();
      onSelectVersion(created.id);
      toastSuccess('已保存并提交新版本构建');
    } catch (err) {
      setSaveErr(errorMessage(err));
    }
  };

  const mdlManifest = versionDetail.data?.mdlManifest ?? null;

  return (
    <P.PageSection
      title="语义建模工作台"
      description="浏览、编辑版本语义文件并导出项目或 MDL 清单。"
      actions={
        versions.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <Sel.Select
              value={selectedVersionId}
              items={versionOpts}
              onValueChange={(v) => {
                if (v === null || v === selectedVersionId) return;
                setSaveErr(null);
                setAdding(false);
                setAddErr(null);
                onSelectVersion(v);
              }}
            >
              <Sel.SelectTrigger aria-label="选择工作台版本" className="w-60">
                <Sel.SelectValue />
              </Sel.SelectTrigger>
              <Sel.SelectContent>
                <Sel.SelectGroup>
                  {versionOpts.map((o) => (
                    <Sel.SelectItem key={o.value} value={o.value}>
                      {o.label}
                    </Sel.SelectItem>
                  ))}
                </Sel.SelectGroup>
              </Sel.SelectContent>
            </Sel.Select>
            <SmBtn
              disabled={!versionDetail.data || Object.keys(files).length === 0}
              onClick={() => downloadJson(files, `${domainSlug}-${sId(selectedVersionId)}-project.json`)}
            >
              <L.Download data-icon="inline-start" aria-hidden="true" /> 导出项目 JSON
            </SmBtn>
            {mdlManifest !== null && (
              <SmBtn
                onClick={() =>
                  downloadBlob(
                    new Blob([mdlManifest], { type: 'application/json' }),
                    `${domainSlug}-${sId(selectedVersionId)}-mdl.json`,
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
      {versions.length === 0 ? (
        <St.EmptyState
          variant="idle"
          scale="section"
          icon={<L.FolderCode aria-hidden="true" />}
          title="构建首个版本后启用工作台"
          description="导入项目文件或从数据库生成 MDL 后，可在此浏览与编辑语义模型。"
        />
      ) : versionDetail.isPending ? (
        <St.LoadingState rows={4} />
      ) : versionDetail.isError ? (
        <St.ErrorState error={versionDetail.error} onRetry={() => void versionDetail.refetch()} />
      ) : (
        <C.Card hover="static" className="min-w-0">
          <C.CardHeader bordered className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <C.CardTitle className="font-mono text-sm">版本 {sId(selectedVersionId)}</C.CardTitle>
              {selectedVersionMeta && <BuildStatusLabel status={selectedVersionMeta.status} />}
              {isDirty && <StatusBadge tone="warn">有未保存修改</StatusBadge>}
            </div>
            {canBuild && (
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
                <Button
                  type="button"
                  size="sm"
                  disabled={createVersion.isPending || Object.keys(files).length === 0}
                  aria-busy={createVersion.isPending}
                  onClick={() => void handleSaveBuild()}
                >
                  <L.Hammer data-icon="inline-start" aria-hidden="true" />
                  {createVersion.isPending ? '提交中…' : '保存并构建新版本'}
                </Button>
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
                  <span className="text-xs font-medium text-muted-foreground">项目文件 ({allSortedPaths.length})</span>
                  {canBuild && (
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
                {adding && canBuild && (
                  <div className="flex flex-col gap-2 rounded-item bg-sunken p-2.5">
                    <Input
                      value={newPath}
                      onChange={(e) => {
                        setNewPath(e.target.value);
                        setAddErr(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          confirmAddFile();
                        }
                      }}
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
                        {grp.items.map((path) => {
                          const active = path === activePath;
                          return (
                            <Button
                              key={path}
                              type="button"
                              role="option"
                              aria-selected={active}
                              variant={active ? 'secondary' : 'ghost'}
                              size="sm"
                              onClick={() => setSelectedPath(path)}
                              className="justify-start"
                            >
                              <span className="min-w-0 flex-1 truncate text-left font-mono text-xs" title={path}>
                                {path}
                              </span>
                            </Button>
                          );
                        })}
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
                          {fB(byteLen(files[activePath] ?? ''))}
                        </span>
                      </div>
                      {canBuild && activePath !== 'wren_project.yml' && (
                        <SmBtn
                          variant="destructive"
                          disabled={createVersion.isPending}
                          onClick={() => {
                            updateFiles((cur) =>
                              Object.fromEntries(Object.entries(cur).filter(([k]) => k !== activePath)),
                            );
                          }}
                        >
                          <L.Trash2 data-icon="inline-start" aria-hidden="true" /> 删除文件
                        </SmBtn>
                      )}
                    </div>
                    <Textarea
                      aria-label={`编辑文件 ${activePath}`}
                      value={files[activePath] ?? ''}
                      readOnly={!canBuild}
                      disabled={createVersion.isPending}
                      spellCheck={false}
                      rows={18}
                      onChange={(e) => {
                        const val = e.target.value;
                        updateFiles((cur) => ({ ...cur, [activePath]: val }));
                      }}
                      className="min-h-80 font-mono text-xs leading-5"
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
      <BlockerConfirm
        blocker={blocker}
        title="放弃语义文件更改？"
        pending={createVersion.isPending}
        pendingDesc="正在提交新版本构建，请等待完成。"
        idleDesc="离开后在工作台中未提交的文件修改会丢失。"
      />
    </P.PageSection>
  );
}

export function SqlPlaygroundCard({
  domainId,
  readyVersions,
  onlineVersionId,
  canBuild,
  canUpdate,
}: {
  domainId: string;
  readyVersions: DataDomainVersion[];
  onlineVersionId: string | null;
  canBuild: boolean;
  canUpdate: boolean;
}) {
  const identities = Q.useDataDomainIdentities(domainId);
  const dryPlan = Q.useDryPlanDataDomain(domainId);
  const previewQuery = Q.usePreviewDataDomainQuery(domainId);

  const defaultReadyId = readyVersions.find((v) => v.id === onlineVersionId)?.id ?? readyVersions[0]?.id ?? '';
  const [pickedVersionId, setPickedVersionId] = useState(defaultReadyId);
  const activeVersionId = readyVersions.some((v) => v.id === pickedVersionId) ? pickedVersionId : defaultReadyId;

  const [sql, setSql] = useState('');
  const [businessId, setBusinessId] = useState<string>('__none__');
  const [maxRows, setMaxRows] = useState<number>(100);
  const [dryPlanState, setDryPlanState] = useState<
    { kind: 'ok'; data: DataDomainDryPlanResult } | { kind: 'err'; error: string } | null
  >(null);
  const [previewState, setPreviewState] = useState<
    { kind: 'ok'; data: DataDomainPreviewQueryResult; sql: string; seq: number } | { kind: 'err'; error: string } | null
  >(null);
  const [seq, setSeq] = useState(0);

  const versionOpts = useMemo(
    () =>
      readyVersions.map((v) => ({
        value: v.id,
        label: `${sId(v.id)}${v.id === onlineVersionId ? ' (在线)' : ''} · ${fRel(v.updatedAt)}`,
      })),
    [readyVersions, onlineVersionId],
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
  const simBusinessId = canUpdate && businessId !== '__none__' ? businessId : undefined;

  const runDryPlan = async () => {
    if (!activeVersionId || !trimmedSql) return;
    setDryPlanState(null);
    try {
      const data = await dryPlan.mutateAsync({
        versionId: activeVersionId,
        sql: trimmedSql,
        ...(simBusinessId ? { businessId: simBusinessId } : {}),
      });
      setDryPlanState({ kind: 'ok', data });
    } catch (err) {
      setDryPlanState({ kind: 'err', error: errorMessage(err) });
    }
  };

  const runPreview = async () => {
    if (!activeVersionId || !trimmedSql || !canBuild) return;
    setPreviewState(null);
    const nextSeq = seq + 1;
    setSeq(nextSeq);
    try {
      const data = await previewQuery.mutateAsync({
        versionId: activeVersionId,
        sql: trimmedSql,
        maxRows: Math.min(500, Math.max(1, Math.round(maxRows || 100))),
        ...(simBusinessId ? { businessId: simBusinessId } : {}),
      });
      setPreviewState({ kind: 'ok', data, sql: trimmedSql, seq: nextSeq });
    } catch (err) {
      setPreviewState({ kind: 'err', error: errorMessage(err) });
    }
  };

  return (
    <P.PageSection title="SQL 校验与预览演练台" description="针对任意就绪版本执行 Dry-Plan 转译校验或预览查询。">
      {readyVersions.length === 0 ? (
        <St.EmptyState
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
                <Fd.FieldLabel htmlFor={`${domainId}-pg-ver`}>目标就绪版本</Fd.FieldLabel>
                <Sel.Select
                  value={activeVersionId}
                  items={versionOpts}
                  disabled={running}
                  onValueChange={(v) => v !== null && setPickedVersionId(v)}
                >
                  <Sel.SelectTrigger id={`${domainId}-pg-ver`} className="w-full">
                    <Sel.SelectValue />
                  </Sel.SelectTrigger>
                  <Sel.SelectContent>
                    <Sel.SelectGroup>
                      {versionOpts.map((o) => (
                        <Sel.SelectItem key={o.value} value={o.value}>
                          {o.label}
                        </Sel.SelectItem>
                      ))}
                    </Sel.SelectGroup>
                  </Sel.SelectContent>
                </Sel.Select>
              </Fd.Field>

              <Fd.Field className="w-52">
                <Fd.FieldLabel htmlFor={`${domainId}-pg-biz`}>身份视角（可选）</Fd.FieldLabel>
                <Sel.Select
                  value={canUpdate ? businessId : '__none__'}
                  items={identityOpts}
                  disabled={running || !canUpdate}
                  onValueChange={(v) => v !== null && setBusinessId(v)}
                >
                  <Sel.SelectTrigger id={`${domainId}-pg-biz`} className="w-full">
                    <Sel.SelectValue />
                  </Sel.SelectTrigger>
                  <Sel.SelectContent>
                    <Sel.SelectGroup>
                      {identityOpts.map((o) => (
                        <Sel.SelectItem key={o.value} value={o.value}>
                          {o.label}
                        </Sel.SelectItem>
                      ))}
                    </Sel.SelectGroup>
                  </Sel.SelectContent>
                </Sel.Select>
              </Fd.Field>

              {canBuild && (
                <Fd.Field className="w-36">
                  <Fd.FieldLabel htmlFor={`${domainId}-pg-rows`}>最大行数</Fd.FieldLabel>
                  <NumberInput
                    value={maxRows}
                    min={1}
                    max={500}
                    step={10}
                    disabled={running}
                    onValueChange={(v, d) => {
                      if (d.reason === 'input-commit') return d.cancel();
                      setMaxRows(v ?? 100);
                    }}
                  >
                    <NumberInputGroup>
                      <NumberInputDecrement />
                      <NumberInputControl id={`${domainId}-pg-rows`} inputMode="numeric" />
                      <NumberInputIncrement />
                    </NumberInputGroup>
                  </NumberInput>
                </Fd.Field>
              )}
            </div>

            <Fd.Field>
              <Fd.FieldLabel htmlFor={`${domainId}-pg-sql`}>SQL 语句</Fd.FieldLabel>
              <Textarea
                id={`${domainId}-pg-sql`}
                value={sql}
                onChange={(e) => setSql(e.target.value)}
                rows={5}
                spellCheck={false}
                disabled={running}
                placeholder="SELECT * FROM orders LIMIT 20"
                className="min-h-28 font-mono text-xs leading-5"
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
                {dryPlan.isPending ? '校验中…' : 'Dry-Plan 校验'}
              </Button>
              {canBuild && (
                <Button
                  type="button"
                  disabled={running || !trimmedSql}
                  aria-busy={previewQuery.isPending}
                  onClick={() => void runPreview()}
                >
                  <L.Play data-icon="inline-start" aria-hidden="true" />
                  {previewQuery.isPending ? '查询中…' : '预览查询'}
                </Button>
              )}
            </div>

            {dryPlanState && (
              <div className="flex min-w-0 flex-col gap-1.5">
                {dryPlanState.kind === 'err' ? (
                  <StructuredErrorAlert title="Dry-Plan 请求失败" error={dryPlanState.error} />
                ) : dryPlanState.data.ok ? (
                  <>
                    <p className="text-xs font-medium text-success">Dry-Plan 校验通过（方言转译 SQL）</p>
                    <CodeBlock code={dryPlanState.data.dialectSql ?? ''} maxHeight="12rem" />
                  </>
                ) : (
                  <StructuredErrorAlert
                    title="Dry-Plan 校验未通过"
                    error={dryPlanState.data.error ?? '校验失败'}
                    code={dryPlanState.data.code}
                    phase={dryPlanState.data.phase}
                  />
                )}
              </div>
            )}

            {previewState && (
              <div className="flex min-w-0 flex-col gap-2">
                {previewState.kind === 'err' ? (
                  <StructuredErrorAlert title="预览查询请求失败" error={previewState.error} />
                ) : previewState.data.ok ? (
                  <Suspense fallback={<Skeleton className="h-24 w-full" />}>
                    <DataDomainResultView
                      key={previewState.seq}
                      result={{
                        columns: previewState.data.columns,
                        rows: previewState.data.rows,
                        rowCount: previewState.data.rowCount,
                        truncated: previewState.data.truncated,
                        sql: previewState.sql,
                      }}
                    />
                  </Suspense>
                ) : (
                  <StructuredErrorAlert
                    title="预览查询失败"
                    error={previewState.data.error}
                    code={previewState.data.code}
                    phase={previewState.data.phase}
                  />
                )}
              </div>
            )}
          </C.CardContent>
        </C.Card>
      )}
    </P.PageSection>
  );
}
