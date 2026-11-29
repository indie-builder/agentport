import type { SkillInput } from '@agentport/shared';
import { rpc } from '../orpc.js';
import { byBody, byId, byOptQuery, withUpdatedAt } from './shared.js';

export default {
  skills: byOptQuery(rpc.skills.list),
  createSkill: byBody(rpc.skills.create),
  importSkillFile: (skillMd: string) => rpc.skills.importFile({ body: { skillMd } }),
  updateSkill: (id: string, input: Partial<SkillInput>, expectedUpdatedAt?: string) =>
    rpc.skills.update({ params: { id }, body: withUpdatedAt(input, expectedUpdatedAt) }),
  deleteSkill: byId(rpc.skills.delete),
  submitSkill: byId(rpc.skills.submit),
  approveSkill: byId(rpc.skills.approve),
  rejectSkill: (id: string, note: string) => rpc.skills.reject({ params: { id }, body: { note } }),
  skillFiles: byId(rpc.skills.files),
  writeSkillFile: (id: string, path: string, content: string) =>
    rpc.skills.writeFile({ params: { id, path }, body: { content } }),
  deleteSkillFile: (id: string, path: string) => rpc.skills.deleteFile({ params: { id, path } }),
};
