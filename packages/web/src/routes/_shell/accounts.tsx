import { createFileRoute } from '@tanstack/react-router';

import { accountsSearchSchema } from '../-search.js';
import { AccountsPage } from '../../pages/accounts.js';

export const Route = createFileRoute('/_shell/accounts')({
  validateSearch: accountsSearchSchema,
  component: AccountsPage,
});
