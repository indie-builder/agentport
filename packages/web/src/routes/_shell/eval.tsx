import { createFileRoute } from '@tanstack/react-router';

import { evalSearchSchema } from '../-search.js';
import { agentsQuery, evalCasesInfiniteQuery, evalRunsInfiniteQuery } from '../../lib/queries/preload.js';
import { prefetchWhenAuthed } from '../../lib/queries/session.js';
import { EvalPage } from '../../pages/eval/index.js';

export const Route = createFileRoute('/_shell/eval')({
  validateSearch: evalSearchSchema,
  loaderDeps: ({ search }) => ({ agent: search.agent }),
  loader: ({ context, deps }) => {
    prefetchWhenAuthed(context.queryClient, ['eval.read'], () => {
      void context.queryClient.prefetchQuery(agentsQuery);
      if (deps.agent) {
        void context.queryClient.prefetchInfiniteQuery(evalCasesInfiniteQuery(deps.agent));
        void context.queryClient.prefetchInfiniteQuery(evalRunsInfiniteQuery(deps.agent));
      }
    });
  },
  component: EvalPage,
});
