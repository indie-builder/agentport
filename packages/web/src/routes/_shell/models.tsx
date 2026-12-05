import { createFileRoute } from '@tanstack/react-router';

import { modelsSearchSchema } from '../-search.js';
import { ModelsPage } from '../../pages/models.js';

export const Route = createFileRoute('/_shell/models')({
  validateSearch: modelsSearchSchema,
  component: ModelsPage,
});
