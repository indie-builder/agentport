import type { OutputFile } from '@agentport/shared';
import { ThumbsDown, ThumbsUp } from 'lucide-react';
import { useState } from 'react';

import { cn } from '../../../lib/cn.js';
import { useSubmitRunFeedback } from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';
import { RunFeedbackPanel } from '../../run/run-feedback.js';
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/popover.js';
import { IconBtn } from './parts.js';

export function TurnFeedbackActions(p: {
  runId: string;
  conversationTitle: string;
  prompt: string;
  messageId: string | null;
  files: OutputFile[];
  canEvaluate: boolean;
}) {
  const submit = useSubmitRunFeedback();
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [quickVoted, setQuickVoted] = useState<'accepted' | 'rejected' | null>(null);

  const handleThumbUp = () => {
    if (quickVoted === 'accepted') {
      setPopoverOpen(true);
      return;
    }
    submit.mutate(
      {
        runId: p.runId,
        decision: 'accepted',
        rating: 5,
        comment: '',
        reason: '',
        ...(p.messageId ? { messageId: p.messageId } : {}),
      },
      {
        onSuccess: () => {
          setQuickVoted('accepted');
          toastSuccess('已点赞该回复');
        },
        onError: toastError,
      },
    );
  };

  return (
    <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
      <span className="inline-flex items-center gap-0.5">
        <IconBtn
          variant="ghost"
          size="icon-sm"
          label={quickVoted === 'accepted' ? '已赞同（点击查看反馈记录）' : '赞同回复'}
          disabled={submit.isPending}
          onClick={handleThumbUp}
          icon={<ThumbsUp className={cn(quickVoted === 'accepted' && 'text-success')} aria-hidden="true" />}
        />
        <PopoverTrigger
          render={
            <IconBtn
              variant="ghost"
              size="icon-sm"
              label="退回或填写详细反馈"
              icon={<ThumbsDown className={cn(quickVoted === 'rejected' && 'text-danger')} aria-hidden="true" />}
            />
          }
        />
      </span>
      <PopoverContent align="end" side="top" className="w-96 max-w-[90vw]">
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-fg">回复验收与反馈</span>
        </div>
        <RunFeedbackPanel
          runId={p.runId}
          conversationTitle={p.conversationTitle}
          prompt={p.prompt}
          messageId={p.messageId}
          files={p.files}
          canEvaluate={p.canEvaluate}
        />
      </PopoverContent>
    </Popover>
  );
}
