import { createFileRoute } from '@tanstack/react-router';

import { auditSearchSchema } from '../-search.js';
import { auditInfiniteQuery, utcWindowIso } from '../../lib/queries/preload.js';
import { prefetchWhenAuthed } from '../../lib/queries/session.js';
import { AuditPage } from '../../pages/audit.js';

export const Route = createFileRoute('/_shell/audit')({
  validateSearch: auditSearchSchema,
  loaderDeps: ({ search }) => ({
    action: search.action,
    status: search.status,
    target: search.target,
    actor: search.actor,
    actorKind: search.actorKind,
    range: search.range,
  }),
  loader: ({ context, deps }) => {
    prefetchWhenAuthed(context.queryClient, ['audit.read'], () => {
      const [action, target, actor] = [deps.action?.trim() ?? '', deps.target?.trim() ?? '', deps.actor?.trim() ?? ''];
      void context.queryClient.prefetchInfiniteQuery(
        auditInfiniteQuery({
          ...(action ? { action } : {}),
          ...(deps.status ? { status: deps.status } : {}),
          ...(target ? { target } : {}),
          ...(actor ? { actor } : {}),
          ...(deps.actorKind ? { actorKind: deps.actorKind } : {}),
          ...(deps.range ? { since: utcWindowIso(Number(deps.range)) } : {}),
        }),
      );
    });
  },
  component: AuditPage,
});
