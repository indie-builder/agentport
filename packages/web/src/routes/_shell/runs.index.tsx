import { createFileRoute } from '@tanstack/react-router';

import { runsSearchSchema } from '../-search.js';
import { RunsPage } from '../../pages/runs/index.js';

export const Route = createFileRoute('/_shell/runs/')({
  validateSearch: runsSearchSchema,
  component: RunsPage,
});
