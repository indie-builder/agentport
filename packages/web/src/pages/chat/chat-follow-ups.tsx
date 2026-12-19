import { useQuery } from '@tanstack/react-query';
import { Sparkles } from 'lucide-react';

import { Button } from '../../components/ui/button.js';
import { rpc } from '../../lib/orpc.js';

export function ChatFollowUpChips(p: {
  conversationId: string | null;
  lastRunId: string | null;
  enabled: boolean;
  onSelect: (question: string) => void;
}) {
  const query = useQuery({
    queryKey: ['chat', 'follow-ups', p.conversationId ?? '', p.lastRunId ?? ''],
    enabled: p.enabled && p.conversationId !== null && p.lastRunId !== null,
    staleTime: 60_000,
    retry: false,
    queryFn: ({ signal }) =>
      rpc.chat.followUpSuggestions({ params: { conversationId: p.conversationId ?? '' } }, { signal }),
  });

  const suggestions = query.data?.suggestions ?? [];
  if (!p.enabled || suggestions.length === 0) return null;

  return (
    <div
      aria-label="推荐追问"
      className="mx-auto flex w-full max-w-220 shrink-0 flex-wrap items-center gap-1.5 px-6 pb-1"
    >
      {suggestions.slice(0, 4).map((text) => (
        <Button
          key={text}
          type="button"
          variant="outline"
          size="sm"
          onClick={() => p.onSelect(text)}
          className="max-w-full"
        >
          <Sparkles data-icon="inline-start" aria-hidden="true" />
          <span className="truncate">{text}</span>
        </Button>
      ))}
    </div>
  );
}
