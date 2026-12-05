import { createFileRoute } from '@tanstack/react-router';

import { evalSearchSchema } from '../-search.js';
import { EvalPage } from '../../pages/eval/index.js';

export const Route = createFileRoute('/_shell/eval')({
  validateSearch: evalSearchSchema,
  component: EvalPage,
});
