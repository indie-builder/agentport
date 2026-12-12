import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

export const DEFAULT_PROFILE = 'default';
export type ProfileConfig = { url: string; token: string };
export type CliConfig = { activeProfile: string; profiles: Record<string, ProfileConfig> };
export type ResolvedAuth = { url: string; token: string; profile: string | null };

export const resolveConfigPath = (): string =>
  process.env.AGENTPORT_CONFIG_PATH?.trim() || join(homedir(), '.config', 'agentport', 'config.json');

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

export const maskToken = (token: string): string =>
  token.length <= 10 ? '***' : `${token.slice(0, 8)}...${token.slice(-4)}`;

export async function readCliConfig(configPath = resolveConfigPath()): Promise<CliConfig> {
  const file = Bun.file(configPath);
  if (!(await file.exists())) return { activeProfile: DEFAULT_PROFILE, profiles: {} };
  const raw: unknown = await file.json();
  if (!raw || typeof raw !== 'object') throw new Error(`配置文件格式无效: ${configPath}`);
  const { activeProfile: ap, profiles: rawProfiles } = raw as { activeProfile?: unknown; profiles?: unknown };
  const activeProfile = typeof ap === 'string' && ap.trim() ? ap.trim() : DEFAULT_PROFILE;
  const profiles: Record<string, ProfileConfig> = {};
  if (rawProfiles && typeof rawProfiles === 'object') {
    for (const [name, entry] of Object.entries(rawProfiles)) {
      if (!entry || typeof entry !== 'object') continue;
      const { url, token } = entry as { url?: unknown; token?: unknown };
      if (typeof url === 'string' && typeof token === 'string') profiles[name] = { url, token };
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
  const reqProfile = opts.profile?.trim();
  const profileName = reqProfile || opts.config.activeProfile;
  const entry = opts.config.profiles[profileName];
  const overUrl = opts.url?.trim() || process.env.AGENTPORT_URL?.trim();
  const overToken = opts.token?.trim() || process.env.AGENTPORT_TOKEN?.trim();
  const rawUrl = overUrl || entry?.url;
  const rawToken = overToken || entry?.token;
  if (reqProfile && !entry && (!rawUrl || !rawToken)) {
    throw new Error(`未找到配置 profile "${reqProfile}"（配置文件: ${opts.configPath}）`);
  }
  if (!rawUrl || !rawToken) {
    throw new Error(
      '缺少 Agentport 连接凭证：请先运行 `agentport login --url <url> --token <atk_...>`，或通过 --url/--token 或 AGENTPORT_URL/AGENTPORT_TOKEN 传入',
    );
  }
  return { url: normalizeServerUrl(rawUrl), token: rawToken, profile: overUrl || overToken ? null : profileName };
}

async function readManifestVersion(fileUrl: URL): Promise<string | null> {
  const file = Bun.file(fileUrl);
  if (!(await file.exists())) return null;
  try {
    const { version } = (await file.json()) as { version?: unknown };
    return typeof version === 'string' && version.trim() ? version.trim() : null;
  } catch {
    return null;
  }
}

export async function resolveCliVersion(baseUrl: string | URL): Promise<string> {
  const own = await readManifestVersion(new URL('../package.json', baseUrl));
  if (own && own !== '0.0.0') return own;
  const workspace = await readManifestVersion(new URL('../../../package.json', baseUrl));
  return workspace ?? own ?? '0.0.0';
}
