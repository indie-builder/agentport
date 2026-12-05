import { createFileRoute } from '@tanstack/react-router';

import { personalSharesSearchSchema } from '../-search.js';
import { PersonalSharesPage } from '../../pages/personal/shares.js';

export const Route = createFileRoute('/_shell/personal/shares')({
  validateSearch: personalSharesSearchSchema,
  component: PersonalSharesPage,
});
