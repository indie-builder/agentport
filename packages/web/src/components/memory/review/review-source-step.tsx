import type { ConversationSummary } from '@agentport/shared';
import { Link } from '@tanstack/react-router';
import { MessageSquare, X } from 'lucide-react';
import type { RefObject } from 'react';
import type { AgentSummary } from '../../../lib/api.js';
import { usePersonalConversations } from '../../../lib/queries.js';
import { FilterSelect } from '../../filter-select.js';
import { EmptyState, ErrorState, LoadingState } from '../../states.js';
import { Button, buttonVariants } from '../../ui/button.js';
import { Checkbox } from '../../ui/checkbox.js';
import { Field, FieldError, FieldTitle } from '../../ui/field.js';
import { MAX_SOURCES, type SelectedSource } from './review-shared.js';

export function ReviewSourceStep({
  agents,
  sourceExpertId,
  sources,
  sourcesError,
  disabled,
  sourcesBoxRef,
  onChangeExpert,
  onRemoveSource,
  onToggleSource,
}: {
  agents: AgentSummary[];
  sourceExpertId: string;
  sources: SelectedSource[];
  sourcesError: string | undefined;
  disabled: boolean;
  sourcesBoxRef: RefObject<HTMLDivElement | null>;
  onChangeExpert: (next: string) => void;
  onRemoveSource: (conversationId: string) => void;
  onToggleSource: (conversation: ConversationSummary) => void;
}) {
  const conversations = usePersonalConversations(sourceExpertId || null);
  const agentOptions = agents.filter((a) => a.enabled).map((a) => ({ value: a.id, label: a.name }));

  return (
    <>
      <div>
        <h3 className="text-base font-medium text-fg">来源</h3>
        <p className="mt-0.5 text-sm text-muted-foreground">
          先选来源专家，再从该专家的本人会话中选择最多 {MAX_SOURCES} 段。
        </p>
      </div>
      <div className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <FieldTitle id="memory-review-sources-label">来源会话</FieldTitle>
          <span className="text-xs text-muted-foreground">
            已选 {sources.length} / {MAX_SOURCES}
          </span>
        </div>

        <Field data-disabled={disabled}>
          <FilterSelect
            value={sourceExpertId}
            onValueChange={onChangeExpert}
            options={agentOptions}
            label="来源专家"
            className="w-full sm:w-56"
          />
        </Field>

        {sources.length > 0 ? (
          <ul aria-label="已选来源会话" className="flex flex-wrap gap-2">
            {sources.map((source) => {
              const agentName = agents.find((a) => a.id === source.agentId)?.name ?? source.agentId;
              return (
                <li
                  key={source.conversationId}
                  className="inline-flex max-w-full items-center gap-1 rounded-tag bg-sunken px-2 py-1 text-xs text-fg"
                >
                  <span className="truncate" title={`${agentName} · ${source.title}`}>
                    {source.title || source.conversationId}
                    <span className="ml-1 text-muted-foreground">{agentName}</span>
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`移除来源会话 ${source.title || source.conversationId}`}
                    disabled={disabled}
                    onClick={() => onRemoveSource(source.conversationId)}
                  >
                    <X aria-hidden="true" />
                  </Button>
                </li>
              );
            })}
          </ul>
        ) : null}

        <Field
          className="gap-1.5"
          data-disabled={disabled}
          data-invalid={sourcesError ? true : undefined}
          aria-labelledby="memory-review-sources-label"
        >
          <div
            ref={sourcesBoxRef}
            className="max-h-52 overflow-y-auto overscroll-contain rounded-lg border border-line"
            aria-invalid={sourcesError ? true : undefined}
            aria-describedby={sourcesError ? 'memory-review-sources-error' : undefined}
            tabIndex={sourcesError ? -1 : undefined}
          >
            {conversations.isPending ? <LoadingState rows={3} /> : null}
            {conversations.isError ? (
              <div className="p-3">
                <ErrorState
                  error={conversations.error}
                  onRetry={() => void conversations.refetch()}
                />
              </div>
            ) : null}
            {conversations.data ? (
              conversations.data.length === 0 ? (
                <EmptyState
                  variant="idle"
                  scale="inline"
                  icon={<MessageSquare className="size-4" aria-hidden="true" />}
                  title="还没有与这位专家的对话记录"
                  description="先发起对话后再来整理记忆提案。"
                  action={
                    <Link
                      to="/chat"
                      search={sourceExpertId ? { agent: sourceExpertId } : {}}
                      className={buttonVariants({ variant: 'link', size: 'sm' })}
                    >
                      去对话
                    </Link>
                  }
                />
              ) : (
                <ul className="divide-y">
                  {conversations.data.map((conversation) => {
                    const checked = sources.some((s) => s.conversationId === conversation.id);
                    return (
                      <li
                        key={conversation.id}
                        className="flex items-center gap-2 px-3 py-2 text-sm transition-colors duration-150 ease-out-soft hover:bg-hover"
                      >
                        <Checkbox
                          id={`memory-review-source-${conversation.id}`}
                          checked={checked}
                          disabled={disabled || (!checked && sources.length >= MAX_SOURCES)}
                          onCheckedChange={() => onToggleSource(conversation)}
                        />
                        <label
                          htmlFor={`memory-review-source-${conversation.id}`}
                          className="min-w-0 flex-1 cursor-pointer truncate text-fg"
                        >
                          {conversation.title || conversation.id}
                        </label>
                      </li>
                    );
                  })}
                </ul>
              )
            ) : null}
          </div>
          {sourcesError ? (
            <FieldError id="memory-review-sources-error">{sourcesError}</FieldError>
          ) : null}
        </Field>
      </div>
    </>
  );
}
