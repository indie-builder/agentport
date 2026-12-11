import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

export const DEFAULT_PROFILE = 'default';

export interface ProfileConfig {
  url: string;
  token: string;
}

export interface CliConfig {
  activeProfile: string;
  profiles: Record<string, ProfileConfig>;
}

export interface ResolvedAuth {
  url: string;
  token: string;
  profile: string | null;
}

export function resolveConfigPath(): string {
  const override = process.env.AGENTPORT_CONFIG_PATH?.trim();
  return override || join(homedir(), '.config', 'agentport', 'config.json');
}

export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`无效的服务端地址: ${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`服务端地址必须使用 http 或 https: ${raw}`);
  }
  return trimmed;
}

export function maskToken(token: string): string {
  if (token.length <= 10) return '***';
  return `${token.slice(0, 8)}...${token.slice(-4)}`;
}

export async function readCliConfig(configPath = resolveConfigPath()): Promise<CliConfig> {
  const file = Bun.file(configPath);
  if (!(await file.exists())) {
    return { activeProfile: DEFAULT_PROFILE, profiles: {} };
  }
  const raw: unknown = await file.json();
  if (!raw || typeof raw !== 'object') {
    throw new Error(`配置文件格式无效: ${configPath}`);
  }
  const obj = raw as { activeProfile?: unknown; profiles?: unknown };
  const activeProfile =
    typeof obj.activeProfile === 'string' && obj.activeProfile.trim() ? obj.activeProfile.trim() : DEFAULT_PROFILE;
  const profiles: Record<string, ProfileConfig> = {};
  if (obj.profiles && typeof obj.profiles === 'object') {
    for (const [name, entry] of Object.entries(obj.profiles)) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as { url?: unknown; token?: unknown };
      if (typeof rec.url === 'string' && typeof rec.token === 'string') {
        profiles[name] = { url: rec.url, token: rec.token };
      }
    }
  }
  return { activeProfile, profiles };
}

export async function writeCliConfig(config: CliConfig, configPath = resolveConfigPath()): Promise<string> {
  const dir = dirname(configPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.${basename(configPath)}.${process.pid}.${crypto.randomUUID()}.tmp`);
  try {
    await writeFile(tmpPath, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await chmod(tmpPath, 0o600);
    await rename(tmpPath, configPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
  return configPath;
}

export function resolveAuth(opts: {
  url?: string | undefined;
  token?: string | undefined;
  profile?: string | undefined;
  config: CliConfig;
  configPath: string;
}): ResolvedAuth {
  const requestedProfile = opts.profile?.trim();
  const profileName = requestedProfile || opts.config.activeProfile;
  const profileEntry = opts.config.profiles[profileName];

  const rawUrl = opts.url?.trim() || process.env.AGENTPORT_URL?.trim() || profileEntry?.url;
  const rawToken = opts.token?.trim() || process.env.AGENTPORT_TOKEN?.trim() || profileEntry?.token;

  if (requestedProfile && !profileEntry && (!rawUrl || !rawToken)) {
    throw new Error(`未找到配置 profile "${requestedProfile}"（配置文件: ${opts.configPath}）`);
  }
  if (!rawUrl || !rawToken) {
    throw new Error(
      '缺少 Agentport 连接凭证：请先运行 `agentport login --url <url> --token <atk_...>`，或通过 --url/--token 或 AGENTPORT_URL/AGENTPORT_TOKEN 传入',
    );
  }

  return {
    url: normalizeServerUrl(rawUrl),
    token: rawToken,
    profile:
      opts.url?.trim() || opts.token?.trim() || process.env.AGENTPORT_URL?.trim() || process.env.AGENTPORT_TOKEN?.trim()
        ? null
        : profileName,
  };
}
