import { createFileRoute } from '@tanstack/react-router';

import { runtimeEnvironmentsSearchSchema } from '../-search.js';
import { RuntimeEnvironmentsPage } from '../../pages/runtime-environments/index.js';

export const Route = createFileRoute('/_shell/runtime-environments/')({
  validateSearch: runtimeEnvironmentsSearchSchema,
  component: RuntimeEnvironmentsPage,
});
