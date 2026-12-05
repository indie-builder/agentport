import { createFileRoute } from '@tanstack/react-router';

import { runtimeEnvironmentDetailSearchSchema } from '../-search.js';
import { RuntimeEnvironmentDetailPage } from '../../pages/runtime-environments/runtime-environment-detail.js';

export const Route = createFileRoute('/_shell/runtime-environments/$environmentId')({
  validateSearch: runtimeEnvironmentDetailSearchSchema,
  component: RuntimeEnvironmentDetailPage,
});
