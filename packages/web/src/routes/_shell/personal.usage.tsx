import { createFileRoute } from '@tanstack/react-router';

import { personalUsageSearchSchema } from '../-search.js';
import { PersonalUsagePage } from '../../pages/personal/usage.js';

export const Route = createFileRoute('/_shell/personal/usage')({
  validateSearch: personalUsageSearchSchema,
  component: PersonalUsagePage,
});
