import { createFileRoute } from '@tanstack/react-router';

import { InviteRegisterPage } from '../pages/auth/invite-register-page.js';

export const Route = createFileRoute('/invite/$code')({
  component: InviteRegisterPage,
});
