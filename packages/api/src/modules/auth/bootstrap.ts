import { type Database, repo } from '@agentport/db';
import { hashPassword } from 'better-auth/crypto';
import type { Config } from '../../config.js';
import { BOOTSTRAP_ADMIN_BUSINESS_ID as ADMIN_ID } from './types.js';

export const ensureDefaultAssistant = (db: Database) =>
  repo.access.ensureDefaultAssistant(db, ADMIN_ID);
export const ensureBootstrap = (db: Database, cfg: Config) =>
  repo.access.ensureBootstrap(db, {
    adminUser: cfg.ADMIN_USER,
    adminBusinessId: ADMIN_ID,
    createPasswordHash: () => hashPassword(cfg.ADMIN_PASSWORD),
  });
