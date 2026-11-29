import * as s from '@agentport/shared';
import { z } from 'zod';
import { contractProcedure, scope } from './base.js';
import { domainErrors } from './errors.js';

const mp = scope({
  base: contractProcedure.errors(domainErrors('INVALID_URL')),
  prefix: '/model-providers',
});
const read = mp.access('models.read');
const manage = mp.access('models.manage');

export const modelProvidersContract = {
  list: read.get('', z.array(s.modelProviderSchema)),
  usage: read.get('/usage', z.array(s.modelProviderUsageSchema)),
  create: manage.created('', s.modelProviderSchema, { body: s.modelProviderCreateSchema }),
  update: manage.patch('/{id}', s.modelProviderSchema, {
    params: s.idParams,
    body: s.modelProviderUpdateSchema,
  }),
  remove: manage.delVoid('/{id}', { errors: ['CONFLICT'], params: s.idParams }),
  test: manage.post('/{id}/test', s.modelProviderTestResultSchema, { params: s.idParams }),
};
