import { isIP } from 'node:net';
import { HTTP_URL_ONLY_MESSAGE, URL_CREDENTIALS_MESSAGE } from '@agentport/shared';
import * as Bun from 'bun';
import ipaddr from 'ipaddr.js';
import { fail } from './errors.js';

const NAT64_PREFIX = ipaddr.IPv6.parseCIDR('64:ff9b::/96');
const DEV_PROXY_V4 = ipaddr.IPv4.parseCIDR('198.18.0.0/15');
const DEV_PROXY_V6 = ipaddr.IPv6.parseCIDR('2001:2::/48');
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

const stripAddress = (ip: string) => ip.replace(/^\[|\]$/g, '').split('%')[0] ?? '';
const defaultPort = (protocol: string) =>
  protocol === 'http:' ? '80' : protocol === 'https:' ? '443' : '';

export function isPrivateAddress(ip: string, allowDevProxy = false): boolean {
  const address = stripAddress(ip);
  if (!isIP(address)) return true;
  const parsed = ipaddr.process(address);
  if (allowDevProxy && parsed.match(parsed instanceof ipaddr.IPv6 ? DEV_PROXY_V6 : DEV_PROXY_V4))
    return false;
  if (parsed instanceof ipaddr.IPv6 && parsed.match(NAT64_PREFIX)) {
    return ipaddr.fromByteArray(parsed.toByteArray().slice(-4)).range() !== 'unicast';
  }
  return parsed.range() !== 'unicast';
}

export function isLoopbackAddress(ip: string): boolean {
  const address = stripAddress(ip);
  return isIP(address)
    ? ipaddr.process(address).range() === 'loopback'
    : address.toLowerCase() === 'localhost';
}

async function assertSafeUrlInternal(
  raw: string,
  nodeEnv: string | undefined,
  allowDevLocal: boolean,
): Promise<void> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    fail('INVALID_URL', '地址格式不合法');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    fail('INVALID_URL', HTTP_URL_ONLY_MESSAGE);
  if (url.username || url.password) fail('INVALID_URL', URL_CREDENTIALS_MESSAGE);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (allowDevLocal && nodeEnv === 'development' && LOCAL_HOSTS.has(host.toLowerCase())) return;

  let addresses: string[];
  if (isIP(host)) {
    addresses = [host];
  } else {
    try {
      addresses = (await Bun.dns.lookup(host, { backend: 'system' })).map((a) => a.address);
    } catch (err) {
      fail('INVALID_URL', `无法解析地址 ${host}`, { retryable: true, cause: err });
    }
  }
  if (
    addresses.length === 0 ||
    addresses.some((addr) => isPrivateAddress(addr, nodeEnv === 'development'))
  ) {
    fail('INVALID_URL', '该地址解析到内网，生产环境不允许');
  }
}

export const assertSafeUrl = (
  raw: string,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): Promise<void> => assertSafeUrlInternal(raw, nodeEnv, true);

function parseAllowlistEntry(raw: string): { host: string; port: string | null } {
  if (raw.includes('://')) {
    try {
      const url = new URL(raw);
      return {
        host: url.hostname.replace(/^\[|\]$/g, '').toLowerCase(),
        port: url.port || defaultPort(url.protocol),
      };
    } catch {
      return { host: raw.toLowerCase(), port: null };
    }
  }
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(raw);
  if (bracketed?.[1]) return { host: bracketed[1].toLowerCase(), port: bracketed[2] ?? null };
  const colon = raw.indexOf(':');
  if (colon >= 0 && colon === raw.lastIndexOf(':')) {
    return { host: raw.slice(0, colon).toLowerCase(), port: raw.slice(colon + 1) || null };
  }
  return { host: raw.toLowerCase(), port: null };
}

export async function assertServerEndpoint(
  raw: string,
  opts: { nodeEnv: string | undefined; allowlist: string; allowDevLocal?: boolean },
): Promise<void> {
  const allowDevLocal = opts.allowDevLocal ?? true;
  const nodeEnv = opts.nodeEnv ?? process.env.NODE_ENV;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return assertSafeUrlInternal(raw, nodeEnv, allowDevLocal);
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const port = url.port || defaultPort(url.protocol);
  const allowed = opts.allowlist
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean)
    .map(parseAllowlistEntry);
  if (allowed.some((entry) => entry.host === host && (entry.port === null || entry.port === port)))
    return;
  await assertSafeUrlInternal(raw, nodeEnv, allowDevLocal);
}
