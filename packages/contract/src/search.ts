import { searchQuerySchema, searchResponseSchema } from '@agentport/shared';
import { authed, get } from './base.js';

export const searchContract = {
  search: get('/search', authed, searchResponseSchema, { query: searchQuerySchema }),
};
