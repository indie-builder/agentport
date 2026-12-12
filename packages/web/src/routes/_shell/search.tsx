import { createFileRoute } from '@tanstack/react-router';

import { searchObj } from '../-search.js';
import { SearchPage } from '../../pages/search.js';

const searchPageSchema = searchObj({
  q: (v) => (typeof v === 'string' ? v : undefined),
});

export const Route = createFileRoute('/_shell/search')({
  validateSearch: searchPageSchema,
  component: SearchPage,
});
