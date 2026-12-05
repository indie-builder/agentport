import { marketContract } from '@agentport/contract/market';
import { fail } from '@agentport/core';
import { repo } from '@agentport/db';
import { requireUser } from '../../http/access.js';
import { domainAudit } from '../../http/audit.js';
import { isPgCode } from '../../http/errors.js';
import { routerFor } from '../../http/orpc.js';
import { toApi } from '../skills/api.js';
import { fetchLeaderboard, installFromMarket, searchMarket } from './client.js';

const os = routerFor(marketContract);
const audit = domainAudit('skill');
const ALREADY_INSTALLED = '该技能已安装';

export const marketRouter = os.router({
  list: os.list.handler(
    ({
      input: {
        query: { view, q },
      },
    }) =>
      q === undefined ? fetchLeaderboard(view ?? 'all-time') : q.length < 2 ? [] : searchMarket(q),
  ),
  install: os.install.handler(async ({ context: c, input: { body } }) => {
    const ownerBusinessId = requireUser(c).businessId;
    if (await repo.servers.getSkillBySourceId(c.db, body.id)) fail('CONFLICT', ALREADY_INSTALLED);
    const { skill, files, warnings } = await installFromMarket(body);
    try {
      const row = await repo.servers.createSkillWithFiles(
        c.db,
        { ...skill, sourceId: body.id, ownerBusinessId },
        files,
      );
      await audit(c, 'installed', row.id, { sourceId: body.id });
      return { skill: toApi(row), warnings };
    } catch (err) {
      if (isPgCode(err, '23505')) {
        const dup = await repo.servers.getSkillBySourceId(c.db, body.id);
        fail('CONFLICT', dup ? ALREADY_INSTALLED : '已有同名技能占用该 slug，请先删除后再安装');
      }
      throw err;
    }
  }),
});
