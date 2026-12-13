import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  ArrowRightLeft,
  CircleAlert,
  CircleStop,
  Download,
  FileOutput,
  FileText,
  ShieldAlert,
  SquareArrowOutUpRight,
} from 'lucide-react';
import { type ReactNode, type RefObject, useEffect, useRef, useState } from 'react';

import { StaleNote } from '../../components/chat/chat-thread/parts.js';
import { OutputPreviewBody } from '../../components/chat/conversation-outputs.js';
import { CopyButton } from '../../components/copy-button.js';
import { DetailInspector, InspectorSection } from '../../components/detail-inspector.js';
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
import { api, type ChannelApproval } from '../../lib/api.js';
import * as F from '../../lib/format.js';
import { outputPreviewKind } from '../../lib/output-preview.js';
import * as Q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';

const DL_CLS = buttonVariants({ variant: 'outline', size: 'sm' });
const MONO_XS = 'shrink-0 font-mono text-2xs tabular-nums text-muted-foreground';
const MAX_INLINE_OUTPUT_PILLS = 4;
const PILL_PREVIEW_CLS =
  'inline-flex min-w-0 items-center gap-1.5 rounded-full py-1 pl-2.5 pr-1.5 text-xs text-fg outline-none transition-colors duration-150 ease-out-soft hover:bg-hover focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring focus-visible:outline-offset-2';
const PILL_DL_CLS =
  'inline-flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none transition-colors duration-150 ease-out-soft hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring focus-visible:outline-offset-2';
const Q_NOTE = '由运行发起者或频道管理员回答。';
const fmtArg = (v: unknown) =>
  typeof v === 'string' ? (v === '' ? '""' : v) : v === null || typeof v !== 'object' ? String(v) : JSON.stringify(v);
const idle = (icon: ReactNode, title: string) => <EmptyState variant="idle" scale="panel" icon={icon} title={title} />;
const errState = (q: { error: unknown; refetch: () => Promise<unknown> }, title?: string) => (
  <ErrorState error={q.error} onRetry={() => void q.refetch()} {...defined({ title })} />
);

function ActiveRunActions(p: {
  cid: string;
  rid: string;
  active: boolean;
  canAnswer: boolean;
  approvals: readonly ChannelApproval[];
}) {
  const stop = Q.useStopChannelRun(p.cid);
  const approve = Q.useApproveChannelApproval(p.cid);
  const deny = Q.useDenyChannelApproval(p.cid);
  const stopping = stop.isPending && stop.variables === p.rid;
  return (
    <>
      {p.active && p.canAnswer && (
        <Button
          variant="outline"
          size="sm"
          disabled={stopping}
          aria-busy={stopping}
          onClick={() => stop.mutate(p.rid, { onError: toastError })}
        >
          <CircleStop aria-hidden="true" /> 停止
        </Button>
      )}
      {p.approvals.map((a) => {
        const [denying, approving] = [
          deny.isPending && deny.variables === a.id,
          approve.isPending && approve.variables === a.id,
        ];
        const args = a.argumentsSummary ? Object.entries(a.argumentsSummary) : [];
        const tgt = `${a.serverName ?? a.serverId} / ${a.toolName}`;
        const btn = (verb: '拒绝' | '批准', m: typeof approve, busy: boolean, variant?: 'destructive') => (
          <Button
            size="sm"
            variant={variant}
            disabled={denying || approving}
            aria-busy={busy}
            data-agent-confirm={`${verb} ${tgt} 的工具调用`}
            onClick={() => m.mutate(a.id, { onSuccess: () => toastSuccess(`已${verb}`), onError: toastError })}
          >
            {verb}
          </Button>
        );
        return (
          <div
            key={a.id}
            data-hover="shadow"
            className="cds-card-surface flex min-w-0 flex-wrap items-center gap-2 rounded-card bg-surface px-3 py-2 text-sm"
          >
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
                {btn('拒绝', deny, denying, 'destructive')}
                {btn('批准', approve, approving)}
              </>
            )}
            {args.length > 0 && (
              <>
                <p className="w-full text-xs text-muted-foreground">本轮调用参数；批准后该工具的全部调用均放行</p>
                <dl
                  aria-label="工具调用参数"
                  className="grid min-w-0 basis-full grid-cols-[96px_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2 text-sm"
                >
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
    </>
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
        <RunQuestionCard key={x.requestId} question={x} live={p.canAnswer} respond={respond} readOnlyNote={Q_NOTE} />
      ))}
    </div>
  );
}

function ChannelRunOutputPills(p: {
  cid: string;
  rid: string;
  onOpen: (rid: string, trigger: HTMLElement, outputPath?: string) => void;
}) {
  const outs = Q.useChannelRunOutputs(p.cid, p.rid, 30_000);
  const files = outs.data?.items ?? [];
  if (outs.isPending || outs.isError || files.length === 0) return null;
  const visible = files.slice(0, MAX_INLINE_OUTPUT_PILLS);
  const overflow = files.length - visible.length;
  return (
    <div aria-label="本轮成果文件" className="flex min-w-0 flex-wrap items-center gap-1.5">
      {visible.map((f) => {
        const name = f.path.split('/').at(-1) ?? f.path;
        return (
          <span
            key={f.path}
            className="inline-flex min-w-0 max-w-64 items-center rounded-full border border-line bg-surface pr-0.5"
          >
            <button
              type="button"
              title={`预览 ${f.path}`}
              aria-label={`预览成果 ${f.path}`}
              className={PILL_PREVIEW_CLS}
              onClick={(e) => p.onOpen(p.rid, e.currentTarget, f.path)}
            >
              <FileText className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="min-w-0 truncate font-medium">{name}</span>
              <span className={MONO_XS}>{F.formatBytes(f.size)}</span>
            </button>
            <a
              href={api.channelRunOutputDownloadUrl(p.cid, p.rid, f.path)}
              download={name}
              title={`下载 ${f.path}`}
              aria-label={`下载 ${f.path}`}
              className={PILL_DL_CLS}
            >
              <Download className="size-3" aria-hidden="true" />
            </a>
          </span>
        );
      })}
      {overflow > 0 && (
        <Button variant="outline" size="sm" onClick={(e) => p.onOpen(p.rid, e.currentTarget)}>
          +{overflow} 个成果
        </Button>
      )}
    </div>
  );
}

export function ChannelRunControls(p: {
  cid: string;
  rid: string;
  active: boolean;
  canAnswer: boolean;
  canHandoff: boolean;
  approvals: readonly ChannelApproval[];
  onOpen: (rid: string, trigger: HTMLElement, outputPath?: string) => void;
  onHandoff: () => void;
}) {
  const runApprovals = p.approvals.filter((a) => a.runId === p.rid);
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          aria-label={`查看运行 ${F.shortId(p.rid)}`}
          onClick={(e) => p.onOpen(p.rid, e.currentTarget)}
        >
          <SquareArrowOutUpRight aria-hidden="true" /> 查看运行
        </Button>
        {p.canHandoff && (
          <Button variant="outline" size="sm" onClick={p.onHandoff}>
            <ArrowRightLeft aria-hidden="true" /> 交接
          </Button>
        )}
        {(p.active || runApprovals.length > 0) && (
          <ActiveRunActions
            cid={p.cid}
            rid={p.rid}
            active={p.active}
            canAnswer={p.canAnswer}
            approvals={runApprovals}
          />
        )}
      </div>
      {!p.active && <ChannelRunOutputPills cid={p.cid} rid={p.rid} onOpen={p.onOpen} />}
      {p.active && <ActiveRunQuestions cid={p.cid} rid={p.rid} canAnswer={p.canAnswer} />}
    </div>
  );
}

export function ChannelRunSheet(p: {
  channelId: string;
  runId: string | null;
  initialOutputPath?: string | null;
  canAnswer: boolean;
  canWrite: boolean;
  triggerRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  return (
    <DetailInspector
      item={p.runId}
      onClose={p.onClose}
      triggerRef={p.triggerRef}
      size="lg"
      title="运行详情"
      description={(id) => <span className="font-mono">运行 {F.shortId(id)}</span>}
    >
      {(id) => (
        <RunSheetBody
          key={id}
          channelId={p.channelId}
          runId={id}
          initialOutputPath={p.initialOutputPath ?? null}
          canAnswer={p.canAnswer}
          canWrite={p.canWrite}
        />
      )}
    </DetailInspector>
  );
}

function RunSheetBody(p: {
  channelId: string;
  runId: string;
  initialOutputPath: string | null;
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
  const [sel, setSel] = useState<string | null>(p.initialOutputPath);
  const prev = useRef(active);
  useEffect(() => {
    if (prev.current && !active) void client.invalidateQueries({ queryKey: Q.channelKeys.runOutputs(cid, rid) });
    prev.current = active;
  }, [active, cid, rid, client]);

  if (detail.isPending) return <LoadingState rows={6} />;
  if (!detail.data || !run) return errState(detail);

  const { steps } = detail.data;
  const files = outs.data?.items ?? [];
  const live = active && p.canAnswer;
  const selFile = sel ? files.find((f) => f.path === sel) : undefined;
  const seen = new Map<string, number>();
  const msgId = steps.flatMap((s) => (s.kind === 'assistant' ? [s.messageId ?? null] : [])).at(-1) ?? null;

  return (
    <>
      {detail.isError && <StaleNote onRetry={() => void detail.refetch()} />}
      <RecordRows
        rows={[
          { label: '状态', value: <RunStatusBadge status={run.status} /> },
          { label: '耗时 / 轮次', value: `${F.formatDuration(run.latencyMs)} · ${run.turns ?? '—'} 轮`, mono: true },
          {
            label: '成本 / Tokens',
            value: `${F.formatCost(run.costUsd)} · ${F.formatTokens(run.inputTokens)} / ${F.formatTokens(run.outputTokens)}`,
            mono: true,
          },
        ]}
      />
      {(run.status === 'failed' || run.status === 'timeout') && run.error && (
        <div role="alert" className="flex items-start gap-3 border-y border-line bg-danger-soft px-4 py-3">
          <CircleAlert className="mt-0.5 size-4 shrink-0 text-danger" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-fg">运行{F.runStatusLabel[run.status]}</div>
            <pre className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere] font-mono text-xs leading-5 text-muted-foreground">
              {run.error}
            </pre>
          </div>
          <CopyButton value={run.error} label="复制错误" />
        </div>
      )}
      {qs.isError && errState(qs, '提问状态没有加载出来')}
      {(qs.data?.items.length ?? 0) > 0 && (
        <InspectorSection title="提问">
          {(qs.data?.items ?? []).map((q) => (
            <RunQuestionCard key={q.requestId} question={q} live={live} respond={respond} readOnlyNote={Q_NOTE} />
          ))}
        </InspectorSection>
      )}
      <InspectorSection title="过程">
        {steps.length === 0 ? (
          idle(<Activity className="size-5" aria-hidden="true" />, '本次运行尚未产生步骤事件')
        ) : (
          <Acc.Accordion aria-label="执行步骤">
            {steps.map((s, i) => {
              const base = `${s.at}:${s.kind}:${s.kind === 'tool' ? (s.toolUseId ?? s.name ?? 'tool') : (s.messageId ?? s.kind)}`;
              const n = (seen.get(base) ?? 0) + 1;
              seen.set(base, n);
              const key = n === 1 ? base : `${base}-${n}`;
              const at = F.formatDateTime(s.at);
              return (
                <Acc.AccordionItem key={key} value={key}>
                  <Acc.AccordionTrigger gap="sm" className="min-w-0">
                    <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-1">
                      <span className={`w-5 text-right ${MONO_XS}`}>{i + 1}</span>
                      <span className="min-w-0 flex-1 truncate font-mono text-xs text-fg">{stepName(s)}</span>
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
                <li
                  key={f.path}
                  className="flex min-w-0 flex-wrap items-center gap-2 border-b border-line py-2 last:border-b-0"
                >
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
                  <a
                    href={api.channelRunOutputDownloadUrl(cid, rid, f.path)}
                    download={f.path.split('/').at(-1) ?? f.path}
                    aria-label={`下载 ${f.path}`}
                    className={DL_CLS}
                  >
                    <Download data-icon="inline-start" aria-hidden="true" /> 下载
                  </a>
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
            {selFile && <ChannelOutputPreview cid={cid} rid={rid} file={selFile} />}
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

function ChannelOutputPreview(p: { cid: string; rid: string; file: { path: string; mediaType: string } }) {
  const { path, mediaType } = p.file;
  const kind = outputPreviewKind(mediaType);
  const isBlob = kind === 'image' || kind === 'pdf';
  const content = Q.useChannelRunOutputContent(p.cid, p.rid, kind === 'markdown' || kind === 'text' ? path : null);
  const blob = Q.useChannelRunOutputBlob(p.cid, p.rid, isBlob ? path : null, isBlob);
  return (
    <OutputPreviewBody
      path={path}
      kind={kind}
      mediaType={mediaType}
      downloadHref={api.channelRunOutputDownloadUrl(p.cid, p.rid, path)}
      blob={blob}
      content={content}
    />
  );
}
