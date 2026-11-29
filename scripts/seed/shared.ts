import { isAbsolute, resolve } from 'node:path';
import type { Database } from '@agentport/db';

export interface SeedContext {
  db: Database;
  businessId: string;
  now: Date;
  log: (message: string) => void;
}
export interface DemoAgent {
  id: string;
  slug: string;
  name: string;
}
export interface DemoCatalog {
  agents?: Record<'analyst' | 'support' | 'compliance' | 'engineer', DemoAgent>;
  channels?: Record<'delivery' | 'support', { id: string; name: string }>;
  runs?: {
    succeeded?: { conversationId: string; runId: string };
    failed?: { conversationId: string; runId: string };
  };
}

const repoRoot = Bun.fileURLToPath(new URL('../../', import.meta.url));
export const storageDir = (name: string, fallback: string) => {
  const v = process.env[name] ?? fallback;
  return isAbsolute(v) ? v : resolve(repoRoot, v);
};
export const randomToken = () =>
  crypto.getRandomValues(new Uint8Array(32)).toBase64({ alphabet: 'base64url', omitPadding: true });
