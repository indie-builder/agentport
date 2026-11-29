import type { AgentSummary } from '@agentport/shared';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { Bot } from 'lucide-react';
import { useEffect } from 'react';
import { Page, PageHeader } from '../../components/page.js';
import { EmptyState } from '../../components/states.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import { useAgents, useConversation } from '../../lib/queries.js';
import { ChatWorkspace } from './chat-workspace.js';

const EMPTY_AGENTS: AgentSummary[] = [];

export function ChatPage() {
  const search = useSearch({ from: '/_shell/chat' });
  const navigate = useNavigate();
  const agents = useAgents();
  const conversationId = search.conversation ?? null;
  const detail = useConversation(conversationId);

  const serverAgentId = detail.data?.conversation.agentId ?? null;
  const activeAgentId = serverAgentId ?? search.agent ?? null;

  useEffect(() => {
    if (!serverAgentId || serverAgentId === search.agent) return;
    void navigate({
      to: '/chat',
      search: (previous) => ({ ...previous, agent: serverAgentId }),
      replace: true,
    });
  }, [serverAgentId, search.agent, navigate]);

  if (
    !conversationId &&
    search.agent &&
    agents.isSuccess &&
    !agents.data.some((item) => item.id === search.agent)
  ) {
    return (
      <Page className="mx-auto h-full min-h-0 w-full max-w-220 overflow-y-auto p-6">
        <PageHeader title="对话" className="sr-only" />
        <EmptyState
          variant="permission"
          scale="page"
          icon={<Bot className="size-5" aria-hidden="true" />}
          title="找不到这位专家"
          description="链接中的专家可能已删除或不属于当前工作区。"
          action={
            <Button onClick={() => void navigate({ to: '/chat', search: {}, replace: true })}>
              开始新对话
            </Button>
          }
          secondaryAction={
            <Link to="/agents" className={buttonVariants({ variant: 'outline' })}>
              去找专家
            </Link>
          }
        />
      </Page>
    );
  }

  return (
    <ChatWorkspace
      agents={agents.data ?? EMPTY_AGENTS}
      agentId={activeAgentId}
      conversationId={conversationId}
      agentsError={agents.isError ? agents.error : null}
      onRetryAgents={() => void agents.refetch()}
      output={
        search.outputRun && search.outputPath
          ? {
              runId: search.outputRun,
              path: search.outputPath,
              mode: search.outputMode ?? 'read',
            }
          : null
      }
      onSelectOutput={(selection) => {
        void navigate({
          to: '/chat',
          search: (previous) => ({
            ...previous,
            outputRun: selection.runId,
            outputPath: selection.path,
            outputMode: selection.mode,
          }),
          replace: true,
        });
      }}
      onConversationChange={(id, replace = false) => {
        void navigate({
          to: '/chat',
          search: (previous) => ({
            ...(id !== null && id === previous.conversation
              ? {
                  outputRun: previous.outputRun,
                  outputPath: previous.outputPath,
                  outputMode: previous.outputMode,
                }
              : {}),
            ...(activeAgentId &&
            agents.data?.some((item) => item.id === activeAgentId && !item.isDefault)
              ? { agent: activeAgentId }
              : {}),
            ...(id ? { conversation: id } : {}),
          }),
          replace,
        });
      }}
      onAgentChange={(id) => {
        void navigate({ to: '/chat', search: id === null ? {} : { agent: id } });
      }}
      onSelectSearchResult={(item) => {
        void navigate({
          to: '/chat',
          search: { agent: item.agentId, conversation: item.id },
        });
      }}
    />
  );
}
