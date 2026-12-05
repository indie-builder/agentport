import { createFileRoute } from '@tanstack/react-router';

import { runDetailSearchSchema } from '../-search.js';
import { RunDetailPage } from '../../pages/runs/run-detail.js';

export const Route = createFileRoute('/_shell/runs/$runId')({
  validateSearch: runDetailSearchSchema,
  component: RunDetailPage,
});
