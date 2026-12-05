import { createFileRoute } from '@tanstack/react-router';

import { personalSecuritySearchSchema } from '../-search.js';
import { PersonalSecurityPage } from '../../pages/personal/security.js';

export const Route = createFileRoute('/_shell/personal/security')({
  validateSearch: personalSecuritySearchSchema,
  component: PersonalSecurityPage,
});
