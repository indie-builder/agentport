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

const auth: typeof P.authContract & typeof P.authNativeContract = { ...P.authContract, ...P.authNativeContract };

type Unwrap<T> = { [K in keyof T as K extends `${infer N}Contract` ? N : never]: T[K] };
type ApiContract = Omit<Unwrap<typeof A & typeof P & typeof R>, 'auth' | 'authNative'> & {
  auth: typeof auth;
  knowledge: typeof knowledgeContract;
  v1: typeof externalV1Contract;
};

export const apiContract: ApiContract = {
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
