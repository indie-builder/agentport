import { createFileRoute } from '@tanstack/react-router';

import { skillsSearchSchema } from '../-search.js';
import { SkillsPage } from '../../pages/skills.js';

export const Route = createFileRoute('/_shell/skills')({
  validateSearch: skillsSearchSchema,
  component: SkillsPage,
});
