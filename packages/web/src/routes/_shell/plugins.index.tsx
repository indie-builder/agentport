import { createFileRoute } from '@tanstack/react-router';

import { pluginsSearchSchema } from '../-search.js';
import { PluginsPage } from '../../pages/plugins/index.js';

export const Route = createFileRoute('/_shell/plugins/')({
  validateSearch: pluginsSearchSchema,
  component: PluginsPage,
});
