import { isIP } from 'node:net';

import { HTTP_URL_ONLY_MESSAGE, URL_CREDENTIALS_MESSAGE } from '@agentport/shared';
import * as Bun from 'bun';
import ipaddr from 'ipaddr.js';
import { LRUCache } from 'lru-cache';

import { fail } from './errors.js';

const DNS_CACHE_TTL_MS = 30_000;
const dnsCache = new LRUCache<string, string[]>({ max: 256, ttl: DNS_CACHE_TTL_MS });

const NAT64_PREFIX = ipaddr.IPv6.parseCIDR('64:ff9b::/96');
const DEV_PROXY_V4 = ipaddr.IPv4.parseCIDR('198.18.0.0/15');
const DEV_PROXY_V6 = ipaddr.IPv6.parseCIDR('2001:2::/48');
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const unbracket = (s: string) => s.replace(/^\[|\]$/g, '');
const stripAddress = (ip: string) => unbracket(ip).split('%')[0] ?? '';
const defaultPort = (p: string) => (p === 'http:' ? '80' : p === 'https:' ? '443' : '');

export function isPrivateAddress(ip: string, allowDevProxy = false): boolean {
  const address = stripAddress(ip);
  if (!isIP(address)) return true;
  const parsed = ipaddr.process(address);
  if (allowDevProxy && parsed.match(parsed instanceof ipaddr.IPv6 ? DEV_PROXY_V6 : DEV_PROXY_V4)) return false;
  const effective =
    parsed instanceof ipaddr.IPv6 && parsed.match(NAT64_PREFIX)
      ? ipaddr.fromByteArray(parsed.toByteArray().slice(-4))
      : parsed;
  return effective.range() !== 'unicast';
}

export function isLoopbackAddress(ip: string): boolean {
  const address = stripAddress(ip);
  return isIP(address) ? ipaddr.process(address).range() === 'loopback' : address.toLowerCase() === 'localhost';
}

function parseValidHttpUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    fail('INVALID_URL', '地址格式不合法');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') fail('INVALID_URL', HTTP_URL_ONLY_MESSAGE);
  if (url.username || url.password) fail('INVALID_URL', URL_CREDENTIALS_MESSAGE);
  return url;
}

async function assertSafeUrlInternal(url: URL, nodeEnv: string | undefined, allowDevLocal: boolean): Promise<void> {
  const host = unbracket(url.hostname);
  if (allowDevLocal && nodeEnv === 'development' && LOCAL_HOSTS.has(host.toLowerCase())) return;
  let addresses: string[];
  if (isIP(host)) addresses = [host];
  else {
    const key = host.toLowerCase();
    const cached = dnsCache.get(key);
    if (cached) addresses = cached;
    else {
      try {
        addresses = (await Bun.dns.lookup(host, { backend: 'system' })).map((a) => a.address);
      } catch (err) {
        fail('INVALID_URL', `无法解析地址 ${host}`, { retryable: true, cause: err });
      }
      if (addresses.length) dnsCache.set(key, addresses);
    }
  }
  if (!addresses.length || addresses.some((a) => isPrivateAddress(a, nodeEnv === 'development'))) {
    fail('INVALID_URL', '该地址解析到内网，生产环境不允许');
  }
}

export const assertSafeUrl = (raw: string, nodeEnv: string | undefined = process.env.NODE_ENV): Promise<void> =>
  assertSafeUrlInternal(parseValidHttpUrl(raw), nodeEnv, true);

function parseAllowlistEntry(raw: string): { host: string; port: string | null } {
  if (raw.includes('://')) {
    try {
      const u = new URL(raw);
      return { host: unbracket(u.hostname).toLowerCase(), port: u.port || defaultPort(u.protocol) };
    } catch {
      return { host: raw.toLowerCase(), port: null };
    }
  }
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(raw);
  if (bracketed?.[1]) return { host: bracketed[1].toLowerCase(), port: bracketed[2] ?? null };
  const colon = raw.indexOf(':');
  return colon >= 0 && colon === raw.lastIndexOf(':')
    ? { host: raw.slice(0, colon).toLowerCase(), port: raw.slice(colon + 1) || null }
    : { host: raw.toLowerCase(), port: null };
}

export async function assertServerEndpoint(
  raw: string,
  opts: { nodeEnv: string | undefined; allowlist: string; allowDevLocal?: boolean },
): Promise<void> {
  const url = parseValidHttpUrl(raw);
  const [host, port] = [unbracket(url.hostname).toLowerCase(), url.port || defaultPort(url.protocol)];
  if (opts.allowlist) {
    const allowed = opts.allowlist
      .split(',')
      .map((e) => e.trim())
      .filter(Boolean)
      .map(parseAllowlistEntry);
    if (allowed.some((e) => e.host === host && (e.port === null || e.port === port))) return;
  }
  await assertSafeUrlInternal(url, opts.nodeEnv ?? process.env.NODE_ENV, opts.allowDevLocal ?? true);
}
