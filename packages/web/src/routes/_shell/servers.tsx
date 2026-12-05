import { createFileRoute } from '@tanstack/react-router';

import { serversSearchSchema } from '../-search.js';
import { ServersPage } from '../../pages/servers/index.js';

export const Route = createFileRoute('/_shell/servers')({
  validateSearch: serversSearchSchema,
  component: ServersPage,
});
