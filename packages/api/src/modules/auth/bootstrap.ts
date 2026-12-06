import { type Database, repo } from '@agentport/db';

import type { Config } from '../../config.js';
import { createPasswordCrypto } from './password.js';
import { BOOTSTRAP_ADMIN_BUSINESS_ID as ADMIN_ID } from './types.js';

export const ensureDefaultAssistant = (db: Database) => repo.access.ensureDefaultAssistant(db, ADMIN_ID);
export const ensureBootstrap = (db: Database, cfg: Config) =>
  repo.access.ensureBootstrap(db, {
    adminUser: cfg.ADMIN_USER,
    adminBusinessId: ADMIN_ID,
    createPasswordHash: () => createPasswordCrypto(cfg.FAST_TEST_PASSWORD_HASH).hash(cfg.ADMIN_PASSWORD),
  });
