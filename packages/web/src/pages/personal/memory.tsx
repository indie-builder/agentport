import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { useState } from 'react';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { MemoryReviews, type MemoryReviewView } from '../../components/memory/memory-review.js';
import { PersonalMemoryPanel } from '../../components/memory/personal-memory-panel.js';
import { Page, PageBody, PageHeader, PageTopbar } from '../../components/page.js';
import { can } from '../../lib/access.js';
import { useFormBlocker } from '../../lib/form.js';
import { meQuery } from '../../lib/queries.js';
import { patchSearch } from '../../lib/search.js';

export function PersonalMemoryPage() {
  const me = useQuery(meQuery);
  const [dirty, setDirty] = useState(false);
  const [pending, setPending] = useState(false);
  const [draftResetKey, setDraftResetKey] = useState(0);
  const blocker = useFormBlocker(dirty, pending);

  return (
    <Page>
      <PageTopbar>
        <PageHeader title="个人记忆" />
      </PageTopbar>
      <PageBody>
        <PersonalMemoryPanel
          key={draftResetKey}
          canWrite={can(me.data, 'personal_memory.write')}
          canReview={can(me.data, 'personal_memory.review')}
          canConverse={can(me.data, 'conversations.read')}
          onDirtyChange={setDirty}
          onPendingChange={setPending}
        />
      </PageBody>
      <ConfirmDialog
        open={blocker.status === 'blocked'}
        onClose={() => blocker.reset?.()}
        title="放弃未保存的个人记忆？"
        description="离开后，当前草稿会丢失。可以先保存再继续。"
        confirmLabel="放弃并离开"
        confirmDisabled={pending}
        onConfirm={async () => {
          setDraftResetKey((value) => value + 1);
          blocker.proceed();
        }}
      />
    </Page>
  );
}

export function PersonalReviewsPage() {
  const me = useQuery(meQuery);
  const search = useSearch({ from: '/_shell/personal/reviews' });
  const navigate = useNavigate({ from: '/personal/reviews' });
  const update = (patch: Partial<typeof search>) =>
    void navigate({ to: '/personal/reviews', search: (cur) => patchSearch(cur, patch) });

  return (
    <Page>
      <MemoryReviews
        title="记忆提案"
        agentId={search.agent ?? null}
        onAgentChange={(next) => update({ agent: next ?? undefined })}
        canReview={can(me.data, 'personal_memory.review')}
        canWrite={can(me.data, 'personal_memory.write')}
        canReadConversations={can(me.data, 'conversations.read')}
        canReadAgents={can(me.data, 'agents.read')}
        runId={search.run ?? null}
        onRunChange={(next) => update({ run: next ?? undefined })}
        createRequested={search.create === true}
        onCreateRequestedChange={(next) => update({ create: next ? true : undefined })}
        stage={search.stage ?? null}
        onStageChange={(next: MemoryReviewView | null) => update({ stage: next ?? undefined })}
        view={search.view ?? 'cards'}
        onViewChange={(next) => update({ view: next })}
      />
    </Page>
  );
}
