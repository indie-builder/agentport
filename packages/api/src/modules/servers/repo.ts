import { type Database, repo } from '@agentport/db';
import type { ApiTool, Server } from '@agentport/shared';

import { toApiServer, toApiTool } from '../mcp-kit.js';

export async function getServerWithSecrets(db: Database, id: string, key: string): Promise<Server | null> {
  const row = await repo.servers.getServer(db, id);
  return row ? toApiServer(row, key) : null;
}

export const listTools = async (db: Database, serverId: string): Promise<ApiTool[]> =>
  (await repo.servers.listApiTools(db, serverId)).map(toApiTool);
