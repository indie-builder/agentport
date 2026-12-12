import { createFileRoute } from '@tanstack/react-router';

import { LoginPage } from '../pages/login.js';
import { searchObj } from './-search.js';

const loginSearchSchema = searchObj({
  returnTo: (v) => (typeof v === 'string' ? v : undefined),
  reason: (v): 'expired' | undefined => (v === 'expired' ? 'expired' : undefined),
});

export const Route = createFileRoute('/login')({
  validateSearch: loginSearchSchema,
  component: LoginPage,
});
