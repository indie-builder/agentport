import type { RunStatus } from '../../lib/api.js';
import { runStatusLabel, runStatusVariant } from '../../lib/format.js';
import { StatusBadge } from '../status-badge.js';

export const RunStatusBadge = ({ status }: { status: RunStatus }) => (
  <StatusBadge tone={runStatusVariant[status]}>
    {status === 'running' && <span className="size-1.5 rounded-full bg-fg" aria-hidden="true" />}
    {runStatusLabel[status]}
  </StatusBadge>
);
