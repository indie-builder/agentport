import * as core from '@agentport/core';
import { assertServerEndpoint } from '@agentport/core/net-guard';
import { type Database, repo } from '@agentport/db';
import * as S from '@agentport/shared';

import type { Config } from './config.js';

export type BackgroundProviderConfig = {
  secretKey: string;
  nodeEnv?: Config['NODE_ENV'];
  allowlist?: string | undefined;
};

const BLOCKED_MSG =
  'Matching model providers are unavailable: monthly budget exhausted, endpoint validation failed, or credential unavailable';

export async function resolveBackgroundProviderEnv(
  db: Database,
  model: string,
  config?: BackgroundProviderConfig,
): Promise<Record<string, string> | undefined> {
  if (!config) return undefined;
  const allProviders = await repo.platform.listEnabledModelProviders(db);
  const matching = allProviders.filter((p) => p.models.includes(model));
  if (matching.length === 0) return undefined;

  const now = new Date();
  const month = S.utcMonthStart(now);
  for (const p of matching) {
    if (p.monthlyBudgetUsd !== null) {
      const cost = await repo.platform.providerMonthlyCostUsd(db, p.id, month, now);
      if (cost >= Number(p.monthlyBudgetUsd)) continue;
    }
    try {
      await assertServerEndpoint(p.baseUrl, { nodeEnv: config.nodeEnv, allowlist: config.allowlist ?? '' });
      const baseUrl = new URL(p.baseUrl);
      if ((baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') || baseUrl.username || baseUrl.password)
        continue;
      const credential = (await core.decryptSecrets(p.credentialEncrypted, config.secretKey)).credential ?? '';
      if (!credential) continue;
      return {
        ANTHROPIC_BASE_URL: baseUrl.toString().replace(/\/+$/, ''),
        ANTHROPIC_AUTH_TOKEN: credential,
        ANTHROPIC_API_KEY: '',
      };
    } catch {
      continue;
    }
  }
  throw new Error(BLOCKED_MSG);
}
