import { createFileRoute } from '@tanstack/react-router';

import { skillsSearchSchema } from '../-search.js';
import { skillsInfiniteQuery } from '../../lib/queries/preload.js';
import { prefetchWhenAuthed } from '../../lib/queries/session.js';
import { SkillsPage } from '../../pages/skills.js';

export const Route = createFileRoute('/_shell/skills')({
  validateSearch: skillsSearchSchema,
  loaderDeps: ({ search }) => ({ status: search.status }),
  loader: ({ context, deps }) => {
    prefetchWhenAuthed(context.queryClient, ['skills.read', 'market.read'], (me) => {
      if (me.grants.some((g) => g.permissionId === 'skills.read')) {
        void context.queryClient.prefetchInfiniteQuery(skillsInfiniteQuery(deps.status));
      }
    });
  },
  component: SkillsPage,
});
