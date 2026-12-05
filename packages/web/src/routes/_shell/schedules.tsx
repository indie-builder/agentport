import { createFileRoute } from '@tanstack/react-router';

import { schedulesSearchSchema } from '../-search.js';
import { SchedulesPage } from '../../pages/ops.js';

export const Route = createFileRoute('/_shell/schedules')({
  validateSearch: schedulesSearchSchema,
  component: SchedulesPage,
});
