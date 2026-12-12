import { RedisClient } from 'bun';

export interface LazyRedisOptions {
  connectionTimeout?: number | undefined;
  idleTimeout?: number | undefined;
}

export interface LazyRedisPool {
  get(url: string): Promise<RedisClient>;
  drop(url: string, target: RedisClient): void;
  close(): void;
}

export interface LuaScript {
  readonly source: string;
  readonly sha: string;
}

export function createLazyRedis(opts: LazyRedisOptions = {}): LazyRedisPool {
  const pool = new Map<string, { client: RedisClient; connecting?: Promise<void> | undefined }>();
  const drop = (url: string, target: RedisClient) => {
    if (pool.get(url)?.client === target) pool.delete(url);
    target.onclose = () => undefined;
    target.close();
  };
  return {
    async get(url: string): Promise<RedisClient> {
      let entry = pool.get(url);
      if (!entry) {
        const c = new RedisClient(url, {
          connectionTimeout: opts.connectionTimeout ?? 3_000,
          ...(opts.idleTimeout === undefined ? {} : { idleTimeout: opts.idleTimeout }),
          autoReconnect: false,
        });
        const cur: { client: RedisClient; connecting?: Promise<void> | undefined } = { client: c };
        c.onclose = () => {
          if (pool.get(url) === cur) pool.delete(url);
        };
        pool.set(url, (entry = cur));
      }
      if (!entry.client.connected) {
        const cur = entry;
        cur.connecting ??= cur.client
          .connect()
          .catch((err) => {
            drop(url, cur.client);
            throw err;
          })
          .finally(() => {
            cur.connecting = undefined;
          });
        await cur.connecting;
      }
      return entry.client;
    },
    drop,
    close(): void {
      for (const { client: c } of pool.values()) {
        c.onclose = () => undefined;
        c.close();
      }
      pool.clear();
    },
  };
}

const sharedApiRedis = createLazyRedis({ connectionTimeout: 3_000, idleTimeout: 3_000 });

export const getSharedRedis = (url: string): Promise<RedisClient> => sharedApiRedis.get(url);
export const dropSharedRedis = (url: string, target: RedisClient): void => sharedApiRedis.drop(url, target);
export const closeSharedRedis = (): void => sharedApiRedis.close();

export const defineLuaScript = (source: string): LuaScript => ({
  source,
  sha: new Bun.CryptoHasher('sha1').update(source).digest('hex'),
});

export async function evalLua(
  client: RedisClient,
  script: LuaScript,
  keys: readonly string[],
  args: readonly string[] = [],
): Promise<unknown> {
  const evalArgs = [String(keys.length), ...keys, ...args];
  try {
    return await client.send('EVALSHA', [script.sha, ...evalArgs]);
  } catch (err) {
    if (!(err instanceof Error) || !err.message.includes('NOSCRIPT')) throw err;
    return client.send('EVAL', [script.source, ...evalArgs]);
  }
}
