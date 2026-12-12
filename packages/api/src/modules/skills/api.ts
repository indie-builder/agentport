import { repo } from '@agentport/db';

type SkillRow = NonNullable<Awaited<ReturnType<typeof repo.servers.getSkill>>>;
export const toApi = (r: SkillRow) => {
  const { id, sourceId, createdAt, updatedAt, status, submittedAt, reviewedAt, reviewedBy, reviewNote } = r;
  return {
    ...repo.servers.toSkillDefinition(r),
    id,
    sourceId,
    createdAt,
    updatedAt,
    status,
    submittedAt,
    reviewedAt,
    reviewedBy,
    reviewNote,
  };
};
