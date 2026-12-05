import { createFileRoute } from '@tanstack/react-router';

import { rolesSearchSchema } from '../-search.js';
import { RolesPage } from '../../pages/roles.js';

export const Route = createFileRoute('/_shell/roles')({
  validateSearch: rolesSearchSchema,
  component: RolesPage,
});
