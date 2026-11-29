import { rpc } from '../orpc.js';

export type { OverviewAgentRow } from '@agentport/shared';

export default {
  overview: () => rpc.overview.snapshot({ query: {} }),
  overviewTimeseries: (days = 14) => rpc.overview.timeseries({ query: { days } }),
};
