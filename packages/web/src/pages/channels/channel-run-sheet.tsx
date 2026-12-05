import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  ArrowRightLeft,
  CircleAlert,
  CircleStop,
  Download,
  FileArchive,
  FileOutput,
  FileText,
  ShieldAlert,
  SquareArrowOutUpRight,
} from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { CodeBlock } from '../../components/code-block.js';
import { CopyButton } from '../../components/copy-button.js';
import { DetailInspector, InspectorSection } from '../../components/detail-inspector.js';
import { Markdown } from '../../components/markdown.js';
import { BlobImage } from '../../components/media/blob-image.js';
import { BlobPdf } from '../../components/media/blob-pdf.js';
import { PageNote } from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
import { RunFeedbackPanel } from '../../components/run/run-feedback.js';
import { RunQuestionCard } from '../../components/run/run-question.js';
import { RunStatusBadge } from '../../components/run/run-status-badge.js';
import { StepInspector, stepName } from '../../components/run/run-steps.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import * as Acc from '../../components/ui/accordion.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import { defined } from '../../components/ui/part-class.js';
import { can } from '../../lib/access.js';
import { api, type ChannelApproval, errorMessage } from '../../lib/api.js';
import * as F from '../../lib/format.js';
import { outputPreviewKind } from '../../lib/output-preview.js';
import * as Q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';

const DL_CLS = buttonVariants({ variant: 'outline', size: 'sm' });
const MEDIA_CLS = 'w-full rounded-card border border-line';
const MONO_XS = 'shrink-0 font-mono text-2xs tabular-nums text-muted-foreground';
const FILE_ROW =
  'flex min-w-0 flex-wrap items-center gap-2 border-b border-line py-2 last:border-b-0';
const ERR_BOX = 'flex items-start gap-3 border-y border-line bg-danger-soft px-4 py-3';
const PRE_CLS =
  'mt-1 whitespace-pre-wrap [overflow-wrap:anywhere] font-mono text-xs leading-5 text-muted-foreground';
const STEP_HDR = 'flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-1';
const CARD_CLS =
  'cds-card-surface flex min-w-0 flex-wrap items-center gap-2 rounded-card bg-surface px-3 py-2 text-sm';
const ARGS_DL =
  'grid min-w-0 basis-full grid-cols-[96px_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2 text-sm';
const Q_NOTE = '由运行发起者或频道管理员回答。';

const fmtArg = (v: unknown) =>
  typeof v === 'string'
    ? v === ''
      ? '""'
      : v
    : v === null || typeof v !== 'object'
      ? String(v)
      : JSON.stringify(v);

export const StaleNote = (p: { title?: string; error?: unknown; onRetry: () => void }) => (
  <PageNote
    tone="danger"
    title={p.title ?? '刷新失败，内容仍是上次结果'}
    description={p.error ? errorMessage(p.error) : undefined}
    action={
      <Button variant="outline" size="sm" onClick={p.onRetry}>
        重试
      </Button>
    }
  />
);

const dlLink = (cid: string, rid: string, path: string, label: string, ariaLabel?: string) => (
  <a
    href={api.channelRunOutputDownloadUrl(cid, rid, path)}
    download={path.split('/').at(-1) ?? path}
    aria-label={ariaLabel}
    className={DL_CLS}
  >
    <Download data-icon="inline-start" aria-hidden="true" />
    {label}
  </a>
);

const idle = (icon: ReactNode, title: string, description?: string, action?: ReactNode) => (
  <EmptyState
    variant="idle"
    scale="panel"
    icon={icon}
    title={title}
    {...defined({ description, action })}
  />
);

const errState = (q: { error: unknown; refetch: () => Promise<unknown> }, title?: string) => (
  <ErrorState error={q.error} onRetry={() => void q.refetch()} {...defined({ title })} />
);

export function ChannelRunControls(p: {
  cid: string;
  rid: string;
  active: boolean;
  canAnswer: boolean;
  canHandoff: boolean;
  approvals: readonly ChannelApproval[];
  ops: {
    stop: ReturnType<typeof Q.useStopChannelRun>;
    approve: ReturnType<typeof Q.useApproveChannelApproval>;
    deny: ReturnType<typeof Q.useDenyChannelApproval>;
  };
  onOpen: (rid: string) => void;
  onHandoff: () => void;
}) {
  const { stop, approve, deny } = p.ops;
  const stopping = stop.isPending && stop.variables === p.rid;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          aria-label={`查看运行 ${F.shortId(p.rid)}`}
          onClick={() => p.onOpen(p.rid)}
        >
          <SquareArrowOutUpRight aria-hidden="true" />
          查看运行
        </Button>
        {p.canHandoff && (
          <Button variant="outline" size="sm" onClick={p.onHandoff}>
            <ArrowRightLeft aria-hidden="true" />
            交接
          </Button>
        )}
        {p.active && p.canAnswer && (
          <Button
            variant="outline"
            size="sm"
            disabled={stopping}
            aria-busy={stopping}
            onClick={() => stop.mutate(p.rid, { onError: toastError })}
          >
            <CircleStop aria-hidden="true" />
            停止
          </Button>
        )}
        {p.approvals
          .filter((a) => a.runId === p.rid)
          .map((a) => {
            const denying = deny.isPending && deny.variables === a.id;
            const approving = approve.isPending && approve.variables === a.id;
            const busy = denying || approving;
            const args = a.argumentsSummary ? Object.entries(a.argumentsSummary) : [];
            const tgt = `${a.serverName ?? a.serverId} / ${a.toolName}`;
            const act = (m: typeof approve, msg: string) => () =>
              m.mutate(a.id, { onSuccess: () => toastSuccess(msg), onError: toastError });
            return (
              <div key={a.id} data-hover="shadow" className={CARD_CLS}>
                <ShieldAlert className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
                {p.active && a.approvedAt === null && (
                  <span className="shrink-0 rounded-full bg-warning-soft px-2 py-0.5 text-xs font-medium text-warning">
                    等待授权
                  </span>
                )}
                <span className="min-w-0 break-words text-fg">
                  需要批准：{a.serverName ?? a.serverId} · {a.toolName}
                </span>
                {p.canAnswer && a.approvedAt === null && (
                  <>
                    <Button
                      size="sm"
                      variant="destructive"
                      disabled={busy}
                      aria-busy={denying}
                      data-agent-confirm={`拒绝 ${tgt} 的工具调用`}
                      onClick={act(deny, '已拒绝')}
                    >
                      拒绝
                    </Button>
                    <Button
                      size="sm"
                      disabled={busy}
                      aria-busy={approving}
                      data-agent-confirm={`批准 ${tgt} 的工具调用`}
                      onClick={act(approve, '已批准')}
                    >
                      批准
                    </Button>
                  </>
                )}
                {args.length > 0 && (
                  <>
                    <p className="w-full text-xs text-muted-foreground">
                      本轮调用参数；批准后该工具的全部调用均放行
                    </p>
                    <dl aria-label="工具调用参数" className={ARGS_DL}>
                      {args.map(([k, v]) => (
                        <div key={k} className="contents">
                          <dt className="min-w-0 break-words text-muted-foreground">{k}</dt>
                          <dd className="min-w-0 break-words font-mono text-xs text-fg [overflow-wrap:anywhere]">
                            {fmtArg(v)}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  </>
                )}
              </div>
            );
          })}
      </div>
      {p.active && <ActiveRunQuestions cid={p.cid} rid={p.rid} canAnswer={p.canAnswer} />}
    </div>
  );
}

function ActiveRunQuestions(p: { cid: string; rid: string; canAnswer: boolean }) {
  const q = Q.useChannelRunQuestions(p.cid, p.rid, true);
  const respond = Q.useRespondToChannelQuestion(p.cid);
  if (q.isError && !q.data)
    return (
      <p role="alert" className="text-xs text-danger">
        提问状态没有加载出来。
      </p>
    );
  const pending = (q.data?.items ?? []).filter((x) => x.status === 'pending');
  return pending.length === 0 ? null : (
    <div className="flex min-w-0 flex-col gap-2">
      {pending.map((x) => (
        <RunQuestionCard
          key={x.requestId}
          question={x}
          live={p.canAnswer}
          respond={respond}
          readOnlyNote={Q_NOTE}
        />
      ))}
    </div>
  );
}

export function ChannelRunSheet(p: {
  channelId: string;
  runId: string | null;
  canAnswer: boolean;
  canWrite: boolean;
  onClose: () => void;
}) {
  return (
    <DetailInspector
      item={p.runId}
      onClose={p.onClose}
      size="lg"
      title="运行详情"
      description={(id) => <span className="font-mono">运行 {F.shortId(id)}</span>}
    >
      {(id) => <RunSheetBody key={id} {...p} runId={id} />}
    </DetailInspector>
  );
}

function RunSheetBody(p: {
  channelId: string;
  runId: string;
  canAnswer: boolean;
  canWrite: boolean;
}) {
  const { channelId: cid, runId: rid } = p;
  const detail = Q.useChannelRunDetail(cid, rid);
  const me = useQuery(Q.meQuery);
  const run = detail.data?.run;
  const active = run?.status === 'queued' || run?.status === 'running';
  const qs = Q.useChannelRunQuestions(cid, rid, active);
  const outs = Q.useChannelRunOutputs(cid, rid);
  const respond = Q.useRespondToChannelQuestion(cid);
  const client = useQueryClient();
  const [sel, setSel] = useState<string | null>(null);
  const prev = useRef(active);
  useEffect(() => {
    if (prev.current && !active)
      void client.invalidateQueries({ queryKey: Q.channelKeys.runOutputs(cid, rid) });
    prev.current = active;
  }, [active, cid, rid, client]);

  if (detail.isPending) return <LoadingState rows={6} />;
  if (!detail.data || !run) return errState(detail);

  const { steps } = detail.data;
  const files = outs.data?.items ?? [];
  const live = active && p.canAnswer;
  const selFile = sel ? files.find((f) => f.path === sel) : undefined;
  const seen = new Map<string, number>();
  const rows = [
    { label: '状态', value: <RunStatusBadge status={run.status} /> },
    {
      label: '耗时 / 轮次',
      value: `${F.formatDuration(run.latencyMs)} · ${run.turns ?? '—'} 轮`,
      mono: true,
    },
    {
      label: '成本 / Tokens',
      value: `${F.formatCost(run.costUsd)} · ${F.formatTokens(run.inputTokens)} / ${F.formatTokens(run.outputTokens)}`,
      mono: true,
    },
  ];
  const msgId =
    steps.flatMap((s) => (s.kind === 'assistant' ? [s.messageId ?? null] : [])).at(-1) ?? null;

  return (
    <>
      {detail.isError && <StaleNote onRetry={() => void detail.refetch()} />}
      <RecordRows rows={rows} />
      {(run.status === 'failed' || run.status === 'timeout') && run.error && (
        <div role="alert" className={ERR_BOX}>
          <CircleAlert className="mt-0.5 size-4 shrink-0 text-danger" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-fg">运行{F.runStatusLabel[run.status]}</div>
            <pre className={PRE_CLS}>{run.error}</pre>
          </div>
          <CopyButton value={run.error} label="复制错误" />
        </div>
      )}
      {qs.isError && errState(qs, '提问状态没有加载出来')}
      {(qs.data?.items.length ?? 0) > 0 && (
        <InspectorSection title="提问">
          {(qs.data?.items ?? []).map((q) => (
            <RunQuestionCard
              key={q.requestId}
              question={q}
              live={live}
              respond={respond}
              readOnlyNote={Q_NOTE}
            />
          ))}
        </InspectorSection>
      )}
      <InspectorSection title="过程">
        {steps.length === 0 ? (
          idle(<Activity className="size-5" aria-hidden="true" />, '本次运行尚未产生步骤事件')
        ) : (
          <Acc.Accordion aria-label="执行步骤">
            {steps.map((s, i) => {
              const id =
                s.kind === 'tool' ? (s.toolUseId ?? s.name ?? 'tool') : (s.messageId ?? s.kind);
              const base = `${s.at}:${s.kind}:${id}`;
              const n = (seen.get(base) ?? 0) + 1;
              seen.set(base, n);
              const key = n === 1 ? base : `${base}-${n}`;
              const at = F.formatDateTime(s.at);
              return (
                <Acc.AccordionItem key={key} value={key}>
                  <Acc.AccordionTrigger gap="sm" className="min-w-0">
                    <span className={STEP_HDR}>
                      <span className={`w-5 text-right ${MONO_XS}`}>{i + 1}</span>
                      <span className="min-w-0 flex-1 truncate font-mono text-xs text-fg">
                        {stepName(s)}
                      </span>
                      <span className={MONO_XS} title={`事件时间：${at}`}>
                        {at}
                      </span>
                    </span>
                  </Acc.AccordionTrigger>
                  <Acc.AccordionContent>
                    <StepInspector step={s} index={i} live={live} />
                  </Acc.AccordionContent>
                </Acc.AccordionItem>
              );
            })}
          </Acc.Accordion>
        )}
      </InspectorSection>
      <InspectorSection title="成果">
        {outs.isError && outs.data && <StaleNote onRetry={() => void outs.refetch()} />}
        {outs.isPending ? (
          <LoadingState rows={2} />
        ) : !outs.data ? (
          errState(outs, '成果没有加载出来')
        ) : files.length === 0 ? (
          idle(<FileOutput className="size-5" aria-hidden="true" />, '本轮未产出成果文件')
        ) : (
          <>
            <ul className="flex min-w-0 flex-col">
              {files.map((f) => (
                <li key={f.path} className={FILE_ROW}>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="min-w-0 flex-1"
                    title={f.path}
                    aria-current={sel === f.path ? 'true' : undefined}
                    onClick={() => setSel(f.path)}
                  >
                    <span className="flex min-w-0 flex-1 items-center justify-start gap-1.5 font-normal">
                      <FileText className="size-3.5 shrink-0" aria-hidden="true" />
                      <span className="truncate">{f.path}</span>
                    </span>
                  </Button>
                  <span className={MONO_XS}>{F.formatBytes(f.size)}</span>
                  {dlLink(cid, rid, f.path, '下载', `下载 ${f.path}`)}
                </li>
              ))}
            </ul>
            {outs.data.nextCursor && (
              <Button
                variant="muted"
                size="sm"
                className="self-start"
                disabled={outs.isFetchingNextPage}
                onClick={() => void outs.fetchNextPage()}
              >
                {outs.isFetchingNextPage ? '正在加载…' : '加载更多成果'}
              </Button>
            )}
            {selFile && <OutputPreview cid={cid} rid={rid} file={selFile} />}
          </>
        )}
      </InspectorSection>
      <InspectorSection title="交付验收">
        <RunFeedbackPanel
          runId={rid}
          conversationTitle={detail.data.conversation.title}
          prompt={steps.find((s) => s.kind === 'user')?.text ?? ''}
          messageId={msgId}
          files={files}
          defaultOutputPath={selFile?.path ?? null}
          canEvaluate={can(me.data, 'eval.manage')}
          canWrite={p.canWrite && !active && can(me.data, 'runs.feedback')}
        />
      </InspectorSection>
    </>
  );
}

function OutputPreview(p: { cid: string; rid: string; file: { path: string; mediaType: string } }) {
  const { path, mediaType } = p.file;
  const kind = outputPreviewKind(mediaType);
  const isBlob = kind === 'image' || kind === 'pdf';
  const textQ = Q.useChannelRunOutputContent(
    p.cid,
    p.rid,
    kind === 'markdown' || kind === 'text' ? path : null,
  );
  const blobQ = Q.useChannelRunOutputBlob(p.cid, p.rid, isBlob ? path : null, isBlob);
  if (kind === 'binary') {
    return idle(
      <FileArchive className="size-5" aria-hidden="true" />,
      '此格式不支持在线预览',
      '可下载原件到本地查看。',
      dlLink(p.cid, p.rid, path, '下载原件'),
    );
  }
  const q = isBlob ? blobQ : textQ;
  if (q.isError) return errState(q, '这个文件无法在面板内预览');
  if (q.isPending) return <LoadingState rows={3} />;
  if (isBlob) {
    if (!blobQ.data) return null;
    return kind === 'image' ? (
      <BlobImage
        blob={blobQ.data}
        alt={path}
        className={`max-h-[50vh] object-contain ${MEDIA_CLS}`}
      />
    ) : (
      <BlobPdf blob={blobQ.data} title={path} className={`h-[50vh] ${MEDIA_CLS}`} />
    );
  }
  if (!textQ.data) return null;
  const isJson = mediaType === 'application/json' || /\.json$/i.test(path);
  return kind === 'markdown' ? (
    <Markdown text={textQ.data.content} staticContent />
  ) : (
    <CodeBlock code={textQ.data.content} maxHeight="50vh" copyable={false} json={isJson} />
  );
}
