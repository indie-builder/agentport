export { ApiError, describeError, errorMessage } from '../orpc.js';

import agents from './agents.js';
import audit from './audit.js';
import auth from './auth.js';
import channels from './channels.js';
import chat from './chat.js';
import dataDomains from './data-domains.js';
import domains from './domains.js';
import evalApi from './eval.js';
import health from './health.js';
import knowledge from './knowledge.js';
import overview from './overview.js';
import plugins from './plugins.js';
import runs from './runs.js';
import security from './security.js';
import skills from './skills.js';

export const api = {
  ...agents,
  ...audit,
  ...auth,
  ...channels,
  ...chat,
  ...dataDomains,
  ...domains,
  ...evalApi,
  ...health,
  ...knowledge,
  ...overview,
  ...plugins,
  ...runs,
  ...security,
  ...skills,
};
