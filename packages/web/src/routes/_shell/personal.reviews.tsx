import { createFileRoute } from '@tanstack/react-router';

import { personalReviewsSearchSchema } from '../-search.js';
import { PersonalReviewsPage } from '../../pages/personal/memory.js';

export const Route = createFileRoute('/_shell/personal/reviews')({
  validateSearch: personalReviewsSearchSchema,
  component: PersonalReviewsPage,
});
