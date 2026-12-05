import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { useState } from 'react';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { MemoryReviews, type MemoryReviewView } from '../../components/memory/memory-review.js';
import { PersonalMemoryPanel } from '../../components/memory/personal-memory-panel.js';
import * as P from '../../components/page.js';
import { can } from '../../lib/access.js';
import { useFormBlocker } from '../../lib/form.js';
import { meQuery } from '../../lib/queries.js';

export function PersonalMemoryPage() {
  const me = useQuery(meQuery);
  const [dirty, setDirty] = useState(false);
  const [pending, setPending] = useState(false);
  const [key, setKey] = useState(0);
  const blocker = useFormBlocker(dirty, pending);
  return (
    <P.Page>
      <P.PageTopbar>
        <P.PageHeader title="个人记忆" />
      </P.PageTopbar>
      <P.PageBody>
        <PersonalMemoryPanel
          key={key}
          canWrite={can(me.data, 'personal_memory.write')}
          canReview={can(me.data, 'personal_memory.review')}
          canConverse={can(me.data, 'conversations.read')}
          onDirtyChange={setDirty}
          onPendingChange={setPending}
        />
      </P.PageBody>
      <ConfirmDialog
        open={blocker.status === 'blocked'}
        onClose={() => blocker.reset?.()}
        title="放弃未保存的个人记忆？"
        description="离开后，当前草稿会丢失。可以先保存再继续。"
        confirmLabel="放弃并离开"
        confirmDisabled={pending}
        onConfirm={async () => {
          setKey((v) => v + 1);
          blocker.proceed();
        }}
      />
    </P.Page>
  );
}

export function PersonalReviewsPage() {
  const me = useQuery(meQuery);
  const s = useSearch({ from: '/_shell/personal/reviews' });
  const nav = useNavigate({ from: '/personal/reviews' });
  const go = (p: Record<string, unknown>) =>
    void nav({ to: '/personal/reviews', search: (c) => ({ ...c, ...p }) });
  return (
    <P.Page>
      <MemoryReviews
        title="记忆提案"
        agentId={s.agent ?? null}
        onAgentChange={(v) => go({ agent: v ?? undefined })}
        canReview={can(me.data, 'personal_memory.review')}
        canWrite={can(me.data, 'personal_memory.write')}
        canReadConversations={can(me.data, 'conversations.read')}
        canReadAgents={can(me.data, 'agents.read')}
        runId={s.run ?? null}
        onRunChange={(v) => go({ run: v ?? undefined })}
        createRequested={s.create === true}
        onCreateRequestedChange={(v) => go({ create: v ? true : undefined })}
        stage={s.stage ?? null}
        onStageChange={(v: MemoryReviewView | null) => go({ stage: v ?? undefined })}
        view={s.view ?? 'cards'}
        onViewChange={(v) => go({ view: v })}
      />
    </P.Page>
  );
}
