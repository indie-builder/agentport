import { createFileRoute } from '@tanstack/react-router';

import { channelsSearchSchema } from '../-search.js';
import { ChannelsPage } from '../../pages/channels/index.js';

export const Route = createFileRoute('/_shell/channels/')({
  validateSearch: channelsSearchSchema,
  component: ChannelsPage,
});
