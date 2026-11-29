import * as s from '@agentport/shared';
import { scope } from './base.js';

const integrations = scope({ prefix: '/integrations' });
const read = integrations.access('integrations.read');
const manage = integrations.access('integrations.manage');

export const integrationsContract = {
  tokens: {
    list: read.get('/tokens', s.cursorPageSchema(s.apiTokenSchema), { query: s.pageQuerySchema }),
    create: manage.created('/tokens', s.apiTokenCreateResultSchema, {
      body: s.apiTokenCreateInputSchema,
    }),
    revoke: manage.delVoid('/tokens/{id}', { params: s.idParams }),
  },
  webhooks: {
    list: read.get('/webhooks', s.cursorPageSchema(s.webhookEndpointSchema), {
      query: s.pageQuerySchema,
    }),
    create: manage.created('/webhooks', s.webhookEndpointCreateResultSchema, {
      body: s.webhookEndpointCreateInputSchema,
    }),
    remove: manage.delVoid('/webhooks/{id}', { params: s.idParams }),
  },
};
