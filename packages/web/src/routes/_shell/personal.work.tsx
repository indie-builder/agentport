import { createFileRoute } from '@tanstack/react-router';

import { personalWorkSearchSchema } from '../-search.js';
import { PersonalWorkPage } from '../../pages/personal/work.js';

export const Route = createFileRoute('/_shell/personal/work')({
  validateSearch: personalWorkSearchSchema,
  component: PersonalWorkPage,
});
