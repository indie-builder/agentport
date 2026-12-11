import * as A from './agents.js';
import { externalV1Contract } from './external.js';
import { knowledgeContract } from './knowledge.js';
import * as P from './platform.js';
import * as R from './runtime.js';

export * from './agents.js';
export * from './base.js';
export * from './external.js';
export * from './knowledge.js';
export * from './platform.js';
export * from './runtime.js';

const auth: typeof P.authContract & typeof P.authNativeContract = {
  ...P.authContract,
  ...P.authNativeContract,
};

export const apiContract: {
  agents: typeof A.agentsContract;
  audit: typeof P.auditContract;
  auth: typeof auth;
  channels: typeof R.channelsContract;
  chat: typeof R.chatContract;
  dataDomains: typeof R.dataDomainsContract;
  eval: typeof R.evalContract;
  governance: typeof P.governanceContract;
  integrations: typeof P.integrationsContract;
  knowledge: typeof knowledgeContract;
  market: typeof A.marketContract;
  memory: typeof A.memoryContract;
  memoryReviews: typeof A.memoryReviewsContract;
  modelProviders: typeof P.modelProvidersContract;
  notifications: typeof P.notificationsContract;
  observability: typeof P.observabilityContract;
  ops: typeof P.opsContract;
  outputShares: typeof P.outputSharesContract;
  overview: typeof P.overviewContract;
  personal: typeof P.personalContract;
  plugins: typeof A.pluginsContract;
  runs: typeof R.runsContract;
  runtimeEnvironments: typeof R.runtimeEnvironmentsContract;
  search: typeof P.searchContract;
  security: typeof P.securityContract;
  servers: typeof R.serversContract;
  skills: typeof A.skillsContract;
  v1: typeof externalV1Contract;
  workflows: typeof A.workflowsContract;
} = {
  agents: A.agentsContract,
  audit: P.auditContract,
  auth,
  channels: R.channelsContract,
  chat: R.chatContract,
  dataDomains: R.dataDomainsContract,
  eval: R.evalContract,
  governance: P.governanceContract,
  integrations: P.integrationsContract,
  knowledge: knowledgeContract,
  market: A.marketContract,
  memory: A.memoryContract,
  memoryReviews: A.memoryReviewsContract,
  modelProviders: P.modelProvidersContract,
  notifications: P.notificationsContract,
  observability: P.observabilityContract,
  ops: P.opsContract,
  outputShares: P.outputSharesContract,
  overview: P.overviewContract,
  personal: P.personalContract,
  plugins: A.pluginsContract,
  runs: R.runsContract,
  runtimeEnvironments: R.runtimeEnvironmentsContract,
  search: P.searchContract,
  security: P.securityContract,
  servers: R.serversContract,
  skills: A.skillsContract,
  v1: externalV1Contract,
  workflows: A.workflowsContract,
};
