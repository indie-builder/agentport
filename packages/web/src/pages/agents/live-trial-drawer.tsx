import { Link } from '@tanstack/react-router';
import { ExternalLink, Play, Square, Wrench, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { LazyMarkdown } from '../../components/lazy-markdown.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import { Textarea } from '../../components/ui/textarea.js';
import { errorMessage } from '../../lib/api.js';
import { useCancelRun, useTrialAgent } from '../../lib/queries.js';
import { openChatRunStream, type SseHandle } from '../../lib/sse-stream.js';
import { toastError } from '../../lib/toast.js';

type TrialPhase = 'idle' | 'starting' | 'running' | 'done' | 'error';

export function LiveTrialDrawer(p: {
  agentId: string;
  dirty: boolean;
  canSave: boolean;
  allowedInvalid: boolean;
  disabled: boolean;
  onSaveDraftBeforeTrial: () => Promise<boolean>;
  onClose: () => void;
}) {
  const trial = useTrialAgent();
  const cancelRun = useCancelRun();
  const [prompt, setPrompt] = useState('');
  const [phase, setPhase] = useState<TrialPhase>('idle');
  const [output, setOutput] = useState('');
  const [tools, setTools] = useState<string[]>([]);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [meta, setMeta] = useState<{ runId: string; conversationId: string; status?: string; turns?: number } | null>(
    null,
  );
  const streamRef = useRef<SseHandle | null>(null);
  const genRef = useRef(0);

  const stopStream = () => {
    streamRef.current?.close();
    streamRef.current = null;
  };

  useEffect(() => {
    return () => {
      genRef.current += 1;
      stopStream();
    };
  }, [p.agentId]);

  const running = phase === 'starting' || phase === 'running';

  const startTrial = async () => {
    const text = prompt.trim();
    if (!text || running || p.disabled) return;
    if (p.dirty) {
      if (!p.canSave || p.allowedInvalid) {
        toastError(new Error('当前表单有无法保存的修改，请先修正后再试跑。'));
        return;
      }
      const saved = await p.onSaveDraftBeforeTrial();
      if (!saved) return;
    }
    const gen = ++genRef.current;
    stopStream();
    setPhase('starting');
    setOutput('');
    setTools([]);
    setErrorText(null);
    setMeta(null);

    try {
      const started = await trial.mutateAsync({ id: p.agentId, prompt: text });
      if (genRef.current !== gen) return;
      setMeta({ runId: started.runId, conversationId: started.conversationId });
      setPhase('running');
      const handle = openChatRunStream(`/api/chat/${started.runId}/events`, {
        isActive: () => genRef.current === gen,
        maxNativeRetries: 2,
        onDeltas: (batch) => {
          const chunk = batch.map((b) => b.text).join('');
          if (chunk) setOutput((prev) => prev + chunk);
        },
        onEvent: (ev) => {
          if (ev.type === 'tool_start') {
            setTools((prev) => (prev.includes(ev.name) ? prev : [...prev.slice(-7), ev.name]));
          } else if (ev.type === 'error') {
            setErrorText(ev.message);
            setPhase('error');
          } else if (ev.type === 'run_unavailable') {
            stopStream();
            setErrorText('试跑流连接已失效，可点击下方链接查看运行记录。');
            setPhase('error');
          } else if (ev.type === 'run_finished') {
            stopStream();
            setMeta((prev) =>
              prev ? { ...prev, status: ev.status, ...(ev.turns !== undefined ? { turns: ev.turns } : {}) } : prev,
            );
            if (ev.error) {
              setErrorText(ev.error);
              setPhase('error');
            } else {
              setPhase('done');
            }
          }
        },
        onExhausted: () => {
          setErrorText('试跑连接中断，可点击下方链接查看完整运行结果。');
          setPhase('error');
        },
      });
      streamRef.current = handle;
    } catch (err) {
      if (genRef.current !== gen) return;
      setErrorText(errorMessage(err));
      setPhase('error');
      toastError(err);
    }
  };

  const stopTrial = () => {
    if (!meta?.runId) return;
    genRef.current += 1;
    stopStream();
    setPhase('done');
    cancelRun.mutate(meta.runId, { onError: toastError });
  };

  const badge =
    phase === 'starting' || phase === 'running' ? (
      <StatusBadge tone="brand">运行中</StatusBadge>
    ) : phase === 'done' ? (
      <StatusBadge tone="success">已完成</StatusBadge>
    ) : phase === 'error' ? (
      <StatusBadge tone="danger">异常</StatusBadge>
    ) : null;

  return (
    <aside
      aria-label="热调试试跑"
      className="cds-card-surface flex min-h-0 w-full shrink-0 flex-col rounded-card bg-surface xl:sticky xl:top-0 xl:max-h-[calc(100dvh-11rem)] xl:w-[420px]"
    >
      <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="truncate text-sm font-medium text-fg">热调试试跑</h2>
          {badge}
        </div>
        <Button type="button" variant="ghost" size="icon-sm" aria-label="收起试跑抽屉" onClick={p.onClose}>
          <X aria-hidden="true" />
        </Button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
        {p.dirty && (
          <p role="status" className="rounded-item border border-line bg-warning-soft px-3 py-2 text-xs text-warning">
            检测到未保存修改，开始试跑前将自动保存草稿。
          </p>
        )}

        <div className="flex flex-col gap-2">
          <label htmlFor="live-trial-prompt" className="text-xs font-medium text-muted-foreground">
            调试输入（⌘↵ 直接运行）
          </label>
          <Textarea
            id="live-trial-prompt"
            rows={4}
            value={prompt}
            maxLength={20_000}
            disabled={p.disabled || running}
            placeholder="输入测试问题，直接验证当前草稿表现…"
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault();
                void startTrial();
              }
            }}
          />
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">试跑不影响线上，记忆改动仅记为提案。</span>
            {running && meta ? (
              <Button type="button" variant="outline" size="sm" onClick={stopTrial}>
                <Square className="size-3.5" aria-hidden="true" />
                停止
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                disabled={p.disabled || running || !prompt.trim()}
                aria-busy={running}
                onClick={() => void startTrial()}
              >
                <Play className="size-3.5" aria-hidden="true" />
                {phase === 'starting' ? '启动中…' : p.dirty ? '保存并试跑' : '开始试跑'}
              </Button>
            )}
          </div>
        </div>

        {tools.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            {tools.map((tool) => (
              <span
                key={tool}
                className="inline-flex items-center gap-1 rounded-tag bg-chip px-2 py-0.5 font-mono text-2xs text-muted-foreground"
              >
                <Wrench className="size-3" aria-hidden="true" />
                {tool}
              </span>
            ))}
          </div>
        )}

        {errorText && (
          <div
            role="alert"
            className="rounded-item border border-danger/20 bg-danger-soft px-3 py-2 text-xs text-danger"
          >
            {errorText}
          </div>
        )}

        <div className="flex min-h-40 flex-1 flex-col rounded-item border border-line bg-sunken/50 p-3">
          {output ? (
            <LazyMarkdown text={output} streaming={running} className="text-sm" />
          ) : running ? (
            <p role="status" className="text-xs text-muted-foreground">
              正在流式接收试跑输出…
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">试跑结果将在此实时流式预览。</p>
          )}
        </div>

        {meta && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3 text-xs">
            <span className="text-muted-foreground">
              {meta.turns !== undefined ? `共 ${meta.turns} 轮` : '已创建试跑会话'}
            </span>
            <div className="flex items-center gap-3">
              <Link
                to="/runs/$runId"
                params={{ runId: meta.runId }}
                className="inline-flex items-center gap-1 text-fg underline underline-offset-4"
              >
                查看运行
                <ExternalLink className="size-3" aria-hidden="true" />
              </Link>
              <Link
                to="/chat"
                search={{ conversation: meta.conversationId }}
                className="inline-flex items-center gap-1 text-fg underline underline-offset-4"
              >
                打开会话
                <ExternalLink className="size-3" aria-hidden="true" />
              </Link>
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}
