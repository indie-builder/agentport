import { type Database, repo } from '@agentport/db';

import type { Config } from '../../config.js';
import { invalidateUserAccessCache } from '../../http/access.js';
import { defaultPasswordCrypto, type PasswordCrypto } from './password.js';
import { BOOTSTRAP_ADMIN_BUSINESS_ID as ADMIN_ID } from './types.js';

export const ensureDefaultAssistant = (db: Database) => repo.access.ensureDefaultAssistant(db, ADMIN_ID);
export const ensureBootstrap = async (
  db: Database,
  cfg: Config,
  passwordCrypto: PasswordCrypto = defaultPasswordCrypto,
) => {
  await repo.access.ensureBootstrap(db, {
    adminUser: cfg.ADMIN_USER,
    adminBusinessId: ADMIN_ID,
    createPasswordHash: () => passwordCrypto.hash(cfg.ADMIN_PASSWORD),
  });
  invalidateUserAccessCache(db);
};
