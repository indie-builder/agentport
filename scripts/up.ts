import { chmod } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { runSmoke } from './smoke.js';

const ROOT = resolve(dirname(Bun.fileURLToPath(import.meta.url)), '..');
const ENV_PATH = join(ROOT, '.env');
const ENV_EXAMPLE_PATH = join(ROOT, '.env.example');
const REMOTE_IMAGE_RE = /^(?:ghcr\.io\/|docker\.io\/|[^/]*\.[^/]*\/)/;
const DOUBLE_QUOTE_ESCAPES: Record<string, string> = {
  '"': '"',
  '\\': '\\',
  n: '\n',
  r: '\r',
  t: '\t',
};

function envGet(envText: string, key: string): string {
  let value = '';
  for (const raw of envText.split(/\r?\n/)) {
    const line = raw.replace(/^\s*(?:export\s+)?/, '');
    if (line.startsWith(`${key}=`)) {
      value = line.slice(key.length + 1);
    }
  }
  if (value.length >= 2 && value[0] === '"' && value.at(-1) === '"') {
    return value.slice(1, -1).replace(/\\(["\\nrt])/g, (_, ch: string) => DOUBLE_QUOTE_ESCAPES[ch] ?? ch);
  }
  if (value.length >= 2 && value[0] === "'" && value.at(-1) === "'") {
    return value.slice(1, -1).replace(/'\\''/g, "'");
  }
  return value;
}

function dcUp(msg: string, logs: string[], extraArgs: string[]): void {
  const res = Bun.spawnSync(['docker', 'compose', 'up', '-d', '--wait', '--wait-timeout', '120', ...extraArgs], {
    cwd: ROOT,
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  });
  if (res.exitCode !== 0) {
    Bun.spawnSync(['docker', 'compose', 'ps'], {
      cwd: ROOT,
      stdout: 2,
      stderr: 'inherit',
    });
    Bun.spawnSync(['docker', 'compose', 'logs', '--tail=60', ...logs], {
      cwd: ROOT,
      stdout: 2,
      stderr: 'inherit',
    });
    throw new Error(msg);
  }
}

async function main(): Promise<void> {
  let rebuild = false;
  const baseUrl = process.env.BASE_URL || 'http://localhost:3000';
  const sandboxImage = process.env.SANDBOX_IMAGE || 'agentport/sandbox:dev';
  for (const arg of process.argv.slice(2)) {
    if (arg === '--rebuild') {
      rebuild = true;
    } else if (arg === '-h' || arg === '--help') {
      console.log('用法: bun run up [--rebuild]');
      process.exit(0);
    } else {
      console.error(`未知参数: ${arg}`);
      process.exit(2);
    }
  }

  if (!Bun.which('docker')) {
    throw new Error('未找到 docker');
  }
  if (
    Bun.spawnSync(['docker', 'compose', 'version'], {
      cwd: ROOT,
      stdout: 'ignore',
      stderr: 'ignore',
    }).exitCode !== 0
  ) {
    throw new Error('未找到 docker compose');
  }

  if (!(await Bun.file(ENV_PATH).exists())) {
    const rand = (bytes: number) =>
      crypto.getRandomValues(new Uint8Array(bytes)).toBase64({
        alphabet: 'base64url',
        omitPadding: true,
      });
    const redisPassword = rand(18);
    let text = await Bun.file(ENV_EXAMPLE_PATH).text();
    const generated: Record<string, string> = {
      APP_SECRET_KEY: rand(32),
      JWT_SECRET: rand(32),
      PLATFORM_MCP_TOKEN: rand(32),
      REDIS_PASSWORD: redisPassword,
      REDIS_URL: `redis://:${redisPassword}@localhost:6379`,
      ADMIN_PASSWORD: rand(18),
    };
    for (const [key, value] of Object.entries(generated)) {
      const re = new RegExp(`^${key}=.*$`, 'm');
      text = re.test(text)
        ? text.replace(re, () => `${key}=${value}`)
        : `${text.replace(/\s*$/, '')}\n${key}=${value}\n`;
    }
    const prevUmask = process.umask(0o077);
    try {
      await Bun.write(ENV_PATH, text);
    } finally {
      process.umask(prevUmask);
    }
    await chmod(ENV_PATH, 0o600);
    console.log('已从 .env.example 生成 .env（随机密码已写入 .env 不回显）');
  }
  await chmod(ENV_PATH, 0o600);

  const envText = await Bun.file(ENV_PATH).text();
  const adminUser = process.env.ADMIN_USER || envGet(envText, 'ADMIN_USER');
  const adminPassword = process.env.ADMIN_PASSWORD || envGet(envText, 'ADMIN_PASSWORD');
  const platformMcpToken = envGet(envText, 'PLATFORM_MCP_TOKEN');
  if (!adminPassword) {
    throw new Error('ADMIN_PASSWORD 为空：请在 .env 或环境变量中设置至少 12 字符密码');
  }

  console.log('==> 启动 postgres / redis');
  dcUp('postgres / redis 未在 120 秒内 healthy', ['postgres', 'redis'], ['postgres', 'redis']);

  if (REMOTE_IMAGE_RE.test(sandboxImage)) {
    console.log(`==> 使用远程沙盒镜像 ${sandboxImage}`);
  } else if (
    rebuild ||
    Bun.spawnSync(['docker', 'image', 'inspect', sandboxImage], {
      cwd: ROOT,
      stdout: 'ignore',
      stderr: 'ignore',
    }).exitCode !== 0
  ) {
    console.log(`==> 构建沙盒镜像 ${sandboxImage}`);
    const buildRes = Bun.spawnSync(['docker', 'build', '--target', 'sandbox', '-t', sandboxImage, '.'], {
      cwd: ROOT,
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: 'inherit',
    });
    if (buildRes.exitCode !== 0) {
      throw new Error('构建沙盒镜像失败');
    }
  } else {
    console.log('==> 沙盒镜像已存在，跳过构建（需要重建时加 --rebuild）');
  }

  console.log('==> 迁移并启动 api / worker');
  Bun.spawnSync(['docker', 'compose', 'rm', '-sf', 'migrate'], {
    cwd: ROOT,
    stdout: 'ignore',
    stderr: 'ignore',
  });
  dcUp('api / worker 启动失败', ['migrate', 'api', 'worker'], ['--build', 'api', 'worker']);

  console.log('==> 冒烟测试');
  try {
    await runSmoke({ baseUrl, adminUser, adminPassword, platformMcpToken });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error(`SMOKE FAIL: ${detail}`);
    throw new Error('冒烟测试失败', { cause: err });
  }

  console.log(`部署完成：${baseUrl}`);
  if (!(envGet(envText, 'ANTHROPIC_API_KEY') + envGet(envText, 'ANTHROPIC_AUTH_TOKEN'))) {
    console.log(
      '注意：未配置模型凭据（ANTHROPIC_API_KEY 或 ANTHROPIC_AUTH_TOKEN），补全 .env 后运行 bun run up 重启。',
    );
  }
}

try {
  await main();
} catch (err) {
  console.error(`UP FAIL: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
