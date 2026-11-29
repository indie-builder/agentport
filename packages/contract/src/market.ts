import * as s from '@agentport/shared';
import { z } from 'zod';
import { scope } from './base.js';

const market = scope({ prefix: '/market/skills' });

export const marketContract = {
  list: market.get('', 'market.read', z.array(s.marketSkillSchema), {
    query: z.object({
      view: s.marketViewSchema.optional(),
      q: z.string().trim().max(100).optional(),
    }),
  }),
  install: market.created(
    '/install',
    'market.install',
    z.object({ skill: s.skillSchema, warnings: z.array(z.string()) }),
    {
      errors: ['CONFLICT'],
      body: s.marketInstallInputSchema,
    },
  ),
};
