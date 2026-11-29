export * from './api/knowledge.js';
export * from './api/platform.js';
export * from './api/workspace.js';
export { ApiError, describeError, errorMessage } from './orpc.js';

import knowledge from './api/knowledge.js';
import platform from './api/platform.js';
import workspace from './api/workspace.js';

export const api = {
  ...workspace,
  ...platform,
  ...knowledge,
};
