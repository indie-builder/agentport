import type { ChatContextRef } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import {
  AtSign,
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  FileText,
  LoaderCircle,
  Mic,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

import { cn } from '../../../lib/cn.js';
import { authenticatedFetch, responseApiError, rpc } from '../../../lib/orpc.js';
import * as Q from '../../../lib/queries.js';
import { toast, toastError } from '../../../lib/toast.js';
import { Badge } from '../../ui/badge.js';
import { Button } from '../../ui/button.js';
import { Input } from '../../ui/input.js';
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/popover.js';
import { IconBtn } from './parts.js';

const MAX_CONTEXT_REFS = 10;

function refIcon(kind: ChatContextRef['kind']) {
  if (kind === 'knowledge_base') return <BookOpen className="size-3 shrink-0" aria-hidden="true" />;
  if (kind === 'knowledge_document') return <FileText className="size-3 shrink-0" aria-hidden="true" />;
  return <Sparkles className="size-3 shrink-0" aria-hidden="true" />;
}

export function ContextRefChips(p: {
  refs: readonly ChatContextRef[];
  disabled?: boolean;
  onRemove: (kind: ChatContextRef['kind'], id: string) => void;
}) {
  if (p.refs.length === 0) return null;
  return (
    <div aria-label="已引用上下文" className="flex min-w-0 flex-wrap items-center gap-1.5 px-4 pt-3">
      {p.refs.map((ref) => (
        <Badge key={`${ref.kind}:${ref.id}`} variant="outline" className="max-w-56">
          {refIcon(ref.kind)}
          <span className="truncate">{ref.label ?? ref.id}</span>
          {!p.disabled && (
            <button
              type="button"
              aria-label={`移除引用 ${ref.label ?? ref.id}`}
              onClick={() => p.onRemove(ref.kind, ref.id)}
              className="ml-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
            >
              <X className="size-2.5" aria-hidden="true" />
            </button>
          )}
        </Badge>
      ))}
    </div>
  );
}

export function ContextMentionPopover(p: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  externalQuery?: string | null;
  selectedRefs: readonly ChatContextRef[];
  disabled?: boolean;
  onPick: (ref: ChatContextRef) => void;
}) {
  const [localQuery, setLocalQuery] = useState('');
  const [drillKb, setDrillKb] = useState<{ id: string; name: string } | null>(null);

  const kbs = Q.useKnowledgeBases(p.open);
  const skills = Q.useSkills({ status: 'published', enabled: p.open && drillKb === null });
  const kbDocs = useQuery({
    queryKey: ['chat', 'mention-kb-docs', drillKb?.id ?? ''],
    enabled: p.open && drillKb !== null,
    staleTime: 30_000,
    queryFn: ({ signal }) =>
      rpc.knowledge.bases.documents(
        { params: { id: drillKb?.id ?? '' }, query: { limit: 30, status: 'ready' } },
        { signal },
      ),
  });

  const query = (p.externalQuery ?? localQuery).trim().toLowerCase();
  const isSelected = (kind: ChatContextRef['kind'], id: string) =>
    p.selectedRefs.some((r) => r.kind === kind && r.id === id);
  const atLimit = p.selectedRefs.length >= MAX_CONTEXT_REFS;

  const filteredKbs = useMemo(
    () =>
      (kbs.data ?? [])
        .filter((kb) => kb.status === 'active')
        .filter((kb) => !query || kb.name.toLowerCase().includes(query) || kb.description.toLowerCase().includes(query))
        .slice(0, 12),
    [kbs.data, query],
  );

  const filteredSkills = useMemo(
    () =>
      (skills.data ?? [])
        .filter((sk) => !query || sk.name.toLowerCase().includes(query) || sk.description.toLowerCase().includes(query))
        .slice(0, 12),
    [skills.data, query],
  );

  const filteredDocs = useMemo(
    () => (kbDocs.data?.items ?? []).filter((d) => !query || d.title.toLowerCase().includes(query)).slice(0, 20),
    [kbDocs.data?.items, query],
  );

  const handleOpenChange = (next: boolean) => {
    if (!next) {
      setLocalQuery('');
      setDrillKb(null);
    }
    p.onOpenChange(next);
  };

  const selectRef = (ref: ChatContextRef) => {
    if (isSelected(ref.kind, ref.id)) return;
    if (atLimit) {
      toast.info(`单条消息最多引用 ${MAX_CONTEXT_REFS} 个上下文`);
      return;
    }
    p.onPick(ref);
    setLocalQuery('');
    setDrillKb(null);
  };

  return (
    <Popover open={p.open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        render={
          <IconBtn
            type="button"
            variant="ghost"
            size="icon"
            label="引用知识库或技能（@）"
            disabled={Boolean(p.disabled)}
            icon={<AtSign aria-hidden="true" />}
          />
        }
      />
      <PopoverContent align="start" side="top" sideOffset={8} padding="sm" className="w-80">
        <div className="flex flex-col gap-2">
          {drillKb ? (
            <div className="flex items-center gap-1.5 border-b border-line pb-1.5">
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="返回知识库与技能列表"
                onClick={() => setDrillKb(null)}
              >
                <ChevronLeft className="size-3.5" aria-hidden="true" />
              </Button>
              <span className="min-w-0 flex-1 truncate text-xs font-medium text-fg">{drillKb.name} · 文档</span>
            </div>
          ) : (
            <div className="flex items-center justify-between gap-2 px-1">
              <span className="text-xs font-medium text-fg">引用上下文</span>
              <span className="text-2xs tabular-nums text-muted-foreground">
                {p.selectedRefs.length}/{MAX_CONTEXT_REFS}
              </span>
            </div>
          )}

          {p.externalQuery == null && (
            <Input
              value={localQuery}
              onChange={(e) => setLocalQuery(e.target.value)}
              placeholder={drillKb ? '搜索文档标题…' : '搜索知识库或技能…'}
              aria-label="搜索可引用的上下文"
              className="h-8 text-xs"
            />
          )}

          <div className="flex max-h-64 flex-col gap-2 overflow-y-auto">
            {drillKb ? (
              kbDocs.isPending ? (
                <p className="px-2 py-3 text-xs text-muted-foreground">加载文档中…</p>
              ) : filteredDocs.length === 0 ? (
                <p className="px-2 py-3 text-xs text-muted-foreground">没有匹配的已就绪文档</p>
              ) : (
                <ul className="flex flex-col gap-0.5">
                  {filteredDocs.map((doc) => {
                    const picked = isSelected('knowledge_document', doc.id);
                    return (
                      <li key={doc.id}>
                        <button
                          type="button"
                          disabled={picked || atLimit}
                          onClick={() => selectRef({ kind: 'knowledge_document', id: doc.id, label: doc.title })}
                          className={cn(
                            'flex w-full items-center gap-2 rounded-icon px-2 py-1.5 text-left text-xs text-fg hover:bg-hover disabled:opacity-50',
                          )}
                        >
                          <FileText className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                          <span className="min-w-0 flex-1 truncate">{doc.title}</span>
                          {picked && <Check className="size-3.5 shrink-0 text-success" aria-hidden="true" />}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )
            ) : (
              <>
                <div>
                  <p className="px-2 pb-1 text-2xs font-medium text-muted-foreground">知识库</p>
                  {kbs.isPending ? (
                    <p className="px-2 py-1.5 text-xs text-muted-foreground">加载中…</p>
                  ) : filteredKbs.length === 0 ? (
                    <p className="px-2 py-1.5 text-xs text-muted-foreground">无匹配知识库</p>
                  ) : (
                    <ul className="flex flex-col gap-0.5">
                      {filteredKbs.map((kb) => {
                        const picked = isSelected('knowledge_base', kb.id);
                        return (
                          <li key={kb.id} className="flex items-center gap-0.5">
                            <button
                              type="button"
                              disabled={picked || atLimit}
                              onClick={() => selectRef({ kind: 'knowledge_base', id: kb.id, label: kb.name })}
                              className="flex min-w-0 flex-1 items-center gap-2 rounded-icon px-2 py-1.5 text-left text-xs text-fg hover:bg-hover disabled:opacity-50"
                            >
                              <BookOpen className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                              <span className="min-w-0 flex-1 truncate">{kb.name}</span>
                              {picked && <Check className="size-3.5 shrink-0 text-success" aria-hidden="true" />}
                            </button>
                            <button
                              type="button"
                              title={`选择「${kb.name}」内的单篇文档`}
                              aria-label={`展开「${kb.name}」文档`}
                              onClick={() => setDrillKb({ id: kb.id, name: kb.name })}
                              className="inline-flex size-6 shrink-0 items-center justify-center rounded-icon text-muted-foreground hover:bg-hover hover:text-fg"
                            >
                              <ChevronRight className="size-3.5" aria-hidden="true" />
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>

                <div className="border-t border-line pt-1.5">
                  <p className="px-2 pb-1 text-2xs font-medium text-muted-foreground">技能</p>
                  {skills.isPending ? (
                    <p className="px-2 py-1.5 text-xs text-muted-foreground">加载中…</p>
                  ) : filteredSkills.length === 0 ? (
                    <p className="px-2 py-1.5 text-xs text-muted-foreground">无匹配技能</p>
                  ) : (
                    <ul className="flex flex-col gap-0.5">
                      {filteredSkills.map((sk) => {
                        const picked = isSelected('skill', sk.id);
                        return (
                          <li key={sk.id}>
                            <button
                              type="button"
                              disabled={picked || atLimit}
                              onClick={() => selectRef({ kind: 'skill', id: sk.id, label: sk.name })}
                              className="flex w-full items-center gap-2 rounded-icon px-2 py-1.5 text-left text-xs text-fg hover:bg-hover disabled:opacity-50"
                            >
                              <Sparkles className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                              <span className="min-w-0 flex-1 truncate">{sk.name}</span>
                              {picked && <Check className="size-3.5 shrink-0 text-success" aria-hidden="true" />}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function pickAudioMime(): { mimeType?: string; ext: string } {
  if (typeof MediaRecorder === 'undefined') return { ext: 'webm' };
  const candidates: Array<[string, string]> = [
    ['audio/webm;codecs=opus', 'webm'],
    ['audio/webm', 'webm'],
    ['audio/mp4', 'm4a'],
    ['audio/ogg;codecs=opus', 'ogg'],
  ];
  for (const [mimeType, ext] of candidates) {
    if (MediaRecorder.isTypeSupported(mimeType)) return { mimeType, ext };
  }
  return { ext: 'webm' };
}

function formatTimer(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function VoiceDictationButton(p: { disabled?: boolean; onTranscribed: (text: string) => void }) {
  const [state, setState] = useState<'idle' | 'recording' | 'transcribing'>('idle');
  const [elapsed, setElapsed] = useState(0);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const onTranscribedRef = useRef(p.onTranscribed);
  useEffect(() => {
    onTranscribedRef.current = p.onTranscribed;
  }, [p.onTranscribed]);

  const cleanup = () => {
    if (timerRef.current !== null) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop();
      streamRef.current = null;
    }
    recorderRef.current = null;
  };

  useEffect(() => cleanup, []);

  const stopRecording = () => {
    const rec = recorderRef.current;
    if (rec && rec.state !== 'inactive') rec.stop();
  };

  const startRecording = async () => {
    if (p.disabled || state !== 'idle') return;
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === 'undefined'
    ) {
      toastError(new Error('当前浏览器不支持麦克风录音功能。'));
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      chunksRef.current = [];
      const { mimeType, ext } = pickAudioMime();
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      recorderRef.current = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunksRef.current.push(ev.data);
      };

      recorder.onstop = () => {
        const blob = new Blob(chunksRef.current, { type: mimeType || recorder.mimeType || 'audio/webm' });
        chunksRef.current = [];
        cleanup();
        if (blob.size === 0) {
          setState('idle');
          return;
        }
        setState('transcribing');
        const form = new FormData();
        form.append('file', blob, `voice.${ext}`);
        void authenticatedFetch('/api/chat/transcriptions', { method: 'POST', body: form })
          .then(async (res) => {
            if (!res.ok) throw await responseApiError(res);
            return (await res.json()) as { text?: string };
          })
          .then((data) => {
            const text = data.text?.trim();
            if (text) onTranscribedRef.current(text);
            else toast.info('未识别到有效语音内容');
          })
          .catch((err: unknown) => {
            toastError(err);
          })
          .finally(() => {
            setState('idle');
            setElapsed(0);
          });
      };

      setElapsed(0);
      setState('recording');
      recorder.start();
      timerRef.current = setInterval(() => setElapsed((s) => s + 1), 1000);
    } catch (err: unknown) {
      cleanup();
      setState('idle');
      const msg =
        err instanceof DOMException && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')
          ? '麦克风权限被拒绝，请在浏览器地址栏允许访问麦克风后重试。'
          : err instanceof Error
            ? err.message
            : '无法启动麦克风录音。';
      toastError(new Error(msg));
    }
  };

  if (state === 'recording') {
    return (
      <Button type="button" variant="destructive" size="sm" onClick={stopRecording} aria-label="停止录音并转文字">
        <Square data-icon="inline-start" className="size-3 fill-current" aria-hidden="true" />
        <span className="font-mono text-xs tabular-nums">{formatTimer(elapsed)}</span>
      </Button>
    );
  }

  if (state === 'transcribing') {
    return (
      <span className="inline-flex h-7 items-center gap-1 px-2 text-xs text-muted-foreground">
        <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
        转写中…
      </span>
    );
  }

  return (
    <IconBtn
      type="button"
      variant="ghost"
      size="icon"
      label="语音输入（ASR）"
      disabled={Boolean(p.disabled)}
      onClick={() => void startRecording()}
      icon={<Mic aria-hidden="true" />}
    />
  );
}
