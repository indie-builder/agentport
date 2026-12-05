import { repo } from '@agentport/db';
import type { Skill } from '@agentport/shared';

import { pickIso } from '../../lib/iso.js';

type SkillRow = NonNullable<Awaited<ReturnType<typeof repo.servers.getSkill>>>;
const META = [
  'id',
  'sourceId',
  'createdAt',
  'updatedAt',
  'status',
  'submittedAt',
  'reviewedAt',
  'reviewedBy',
  'reviewNote',
] as const;

export const toApi = (row: SkillRow): Skill => ({
  ...repo.servers.toSkillDefinition(row),
  ...pickIso(row, META),
});
