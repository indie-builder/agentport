import { parseArgs } from 'node:util';

import {
  AgentportClient,
  signWebhookPayload,
  verifyWebhookSignature,
  WEBHOOK_SIGNATURE_HEADER,
  type WebhookEventType,
} from '@agentport/sdk';
import { webhookEventTypeSchema } from '@agentport/shared';

import {
  boolOpt,
  type CommandSpec,
  createClientFromContext,
  createSignalController,
  GLOBAL_OPTIONS,
  parseNonNegIntOpt,
  parsePositiveIntOpt,
  stringArrayOpt,
  stringOpt,
} from './cli-helpers.js';
import { RUN_COMMANDS } from './commands-runs.js';
import {
  DEFAULT_PROFILE,
  maskToken,
  normalizeServerUrl,
  readCliConfig,
  resolveConfigPath,
  writeCliConfig,
} from './config.js';
import { isJsonOutput, printError, printJson, printNdjson, printTable, writeStderr, writeStdout } from './output.js';

const GLOBAL_VALUE_FLAGS = new Set(['--url', '--token', '--profile']);

function parseEventsOpt(raw: string | undefined): WebhookEventType[] | undefined {
  if (!raw?.trim()) return undefined;
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const parsed: WebhookEventType[] = [];
  for (const item of items) {
    const res = webhookEventTypeSchema.safeParse(item);
    if (!res.success) {
      throw new Error(`不支持的事件类型 "${item}"，可选: ${webhookEventTypeSchema.options.join(', ')}`);
    }
    parsed.push(res.data);
  }
  return parsed.length > 0 ? parsed : undefined;
}

function generateTempWebhookSecret(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let hex = '';
  for (const b of bytes) {
    hex += b.toString(16).padStart(2, '0');
  }
  return `whsec_${hex}`;
}

async function readCliVersion(): Promise<string> {
  for (const rel of ['../../../package.json', '../package.json']) {
    const file = Bun.file(new URL(rel, import.meta.url));
    if (await file.exists()) {
      const pkg = (await file.json()) as { version?: unknown };
      if (typeof pkg.version === 'string' && pkg.version) return pkg.version;
    }
  }
  return '0.0.0';
}

const COMMANDS: readonly CommandSpec[] = [
  {
    path: ['login'],
    usage: 'agentport login --url <url> --token <atk_...> [--profile <name>] [--no-verify]',
    summary: '校验连通与 API token 并写入本地凭证配置 (0600)',
    options: { 'no-verify': { type: 'boolean' } },
    async run({ values, json }) {
      const rawUrl = stringOpt(values, 'url') || process.env.AGENTPORT_URL?.trim();
      const rawToken = stringOpt(values, 'token') || process.env.AGENTPORT_TOKEN?.trim();
      if (!rawUrl || !rawToken) {
        throw new Error('login 需要提供 --url <url> 与 --token <atk_...>');
      }
      const url = normalizeServerUrl(rawUrl);
      const token = rawToken.trim();
      const profile = stringOpt(values, 'profile')?.trim() || DEFAULT_PROFILE;
      const noVerify = boolOpt(values, 'no-verify');

      if (!noVerify) {
        const client = new AgentportClient({ baseUrl: url, apiKey: token });
        await client.agents.list({ limit: 1 });
      }

      const configPath = resolveConfigPath();
      const config = await readCliConfig(configPath);
      config.activeProfile = profile;
      config.profiles[profile] = { url, token };
      await writeCliConfig(config, configPath);

      if (json) {
        printJson({ ok: true, profile, url, configPath, verified: !noVerify });
      } else {
        writeStderr(`已登录 profile "${profile}" (${url})${noVerify ? ' [跳过校验]' : ' [已校验]'}`);
        writeStderr(`配置已保存至 ${configPath} (0600)`);
      }
      return 0;
    },
  },
  {
    path: ['config', 'list'],
    usage: 'agentport config list',
    summary: '列出已保存的配置 profiles（脱敏显示 token）',
    options: {},
    async run({ json }) {
      const configPath = resolveConfigPath();
      const config = await readCliConfig(configPath);
      const entries = Object.entries(config.profiles).map(([name, entry]) => ({
        name,
        active: name === config.activeProfile,
        url: entry.url,
        token: maskToken(entry.token),
      }));
      if (json) {
        printJson({ configPath, activeProfile: config.activeProfile, profiles: entries });
      } else {
        printTable(
          ['PROFILE', 'ACTIVE', 'URL', 'TOKEN'],
          entries.map((e) => [e.name, e.active ? '*' : '', e.url, e.token]),
        );
      }
      return 0;
    },
  },
  {
    path: ['config', 'use'],
    usage: 'agentport config use <profile>',
    summary: '切换当前激活的配置 profile',
    options: {},
    async run({ positionals, json }) {
      const target = positionals[0]?.trim();
      if (!target) throw new Error('用法: agentport config use <profile>');
      const configPath = resolveConfigPath();
      const config = await readCliConfig(configPath);
      if (!config.profiles[target]) {
        throw new Error(`profile "${target}" 不存在（配置路径: ${configPath}）`);
      }
      config.activeProfile = target;
      await writeCliConfig(config, configPath);
      if (json) {
        printJson({ ok: true, activeProfile: target, configPath });
      } else {
        writeStderr(`当前激活 profile 已切换为 "${target}"`);
      }
      return 0;
    },
  },
  {
    path: ['config', 'path'],
    usage: 'agentport config path',
    summary: '打印当前配置文件路径',
    options: {},
    async run({ json }) {
      const configPath = resolveConfigPath();
      if (json) printJson({ path: configPath });
      else writeStdout(configPath);
      return 0;
    },
  },
  {
    path: ['agents', 'list'],
    usage: 'agentport agents list [--limit <n>] [--cursor <c>]',
    summary: '列出当前 API token 可访问的已启用专家',
    options: { limit: { type: 'string' }, cursor: { type: 'string' } },
    async run({ values, json }) {
      const client = await createClientFromContext(values);
      const limit = parsePositiveIntOpt(stringOpt(values, 'limit'), '--limit');
      const cursor = stringOpt(values, 'cursor');
      const page = await client.agents.list({ limit, cursor });
      if (json) {
        printJson(page);
      } else {
        printTable(
          ['ID', 'SLUG', 'NAME', 'ROLE', 'UPDATED'],
          page.items.map((a) => [a.id, a.slug, a.name, a.role, a.updatedAt]),
        );
        if (page.nextCursor) writeStderr(`nextCursor: ${page.nextCursor}`);
      }
      return 0;
    },
  },
  ...RUN_COMMANDS,
  {
    path: ['listen'],
    usage: 'agentport listen --forward-to <url> [--events <csv>] [--secret <whsec_...>]',
    summary: '订阅平台实时 Webhook 事件流并签名转发到本地 HTTP 端点',
    options: {
      'forward-to': { type: 'string' },
      events: { type: 'string' },
      secret: { type: 'string' },
    },
    async run({ values, json }) {
      const rawForwardTo = stringOpt(values, 'forward-to');
      if (!rawForwardTo) {
        throw new Error('用法: agentport listen --forward-to <url> [--events <csv>] [--secret <whsec_...>]');
      }
      const forwardTo = normalizeServerUrl(rawForwardTo);
      const events = parseEventsOpt(stringOpt(values, 'events'));
      const providedSecret = stringOpt(values, 'secret')?.trim();
      const secret = providedSecret || generateTempWebhookSecret();
      const client = await createClientFromContext(values);

      writeStderr(`Ready! Forwarding events to ${forwardTo}`);
      if (!providedSecret) {
        writeStderr(`Signing secret (ephemeral): ${secret}`);
      }
      if (events?.length) {
        writeStderr(`Filtering events: ${events.join(', ')}`);
      }

      const { signal, dispose } = createSignalController();
      try {
        for await (const ev of client.events.stream({ events, signal })) {
          const tsSec = Math.floor(Date.now() / 1000);
          const signature = await signWebhookPayload([secret], tsSec, ev.payload);
          const startedAt = performance.now();
          let status: number | null = null;
          let forwardError: string | undefined;
          let res: Response | undefined;
          try {
            res = await fetch(forwardTo, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'user-agent': 'Agentport-CLI/1.0',
                'X-Agentport-Event': ev.eventType,
                'X-Agentport-Delivery': ev.eventId,
                [WEBHOOK_SIGNATURE_HEADER]: signature,
              },
              body: ev.payload,
              signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
            });
            status = res.status;
          } catch (err) {
            if (signal.aborted) break;
            forwardError = err instanceof Error ? err.message : String(err);
          } finally {
            await res?.body?.cancel().catch(() => undefined);
          }
          const latencyMs = Math.round(performance.now() - startedAt);
          if (json) {
            printNdjson({
              eventId: ev.eventId,
              eventType: ev.eventType,
              status,
              latencyMs,
              ...(forwardError !== undefined ? { error: forwardError } : {}),
            });
          } else {
            const statusText = status !== null ? `HTTP ${status}` : `ERROR (${forwardError ?? 'failed'})`;
            writeStdout(
              `${new Date().toISOString()}  ${ev.eventType}  ${ev.eventId}  -> ${statusText} (${latencyMs}ms)`,
            );
          }
        }
      } finally {
        dispose();
      }
      return 0;
    },
  },
  {
    path: ['webhooks', 'verify'],
    usage: 'agentport webhooks verify --secret <whsec_...> --header <Agentport-Signature> --file <path>',
    summary: '离线验证 Webhook 请求体与 Agentport-Signature 签名头',
    options: {
      secret: { type: 'string', multiple: true },
      header: { type: 'string' },
      file: { type: 'string' },
      tolerance: { type: 'string' },
    },
    async run({ values, json }) {
      const secrets = stringArrayOpt(values, 'secret').filter(Boolean);
      const header = stringOpt(values, 'header');
      const filePath = stringOpt(values, 'file');
      const toleranceSeconds = parseNonNegIntOpt(stringOpt(values, 'tolerance'), '--tolerance');

      if (secrets.length === 0 || !header || !filePath) {
        throw new Error('用法: agentport webhooks verify --secret <whsec_...> --header <sig> --file <path|->');
      }

      const rawBody = filePath === '-' ? await Bun.stdin.text() : await Bun.file(filePath).text();
      const valid = await verifyWebhookSignature(
        secrets,
        header,
        rawBody,
        toleranceSeconds !== undefined ? { toleranceSeconds } : undefined,
      );

      if (json) {
        printJson({ valid });
      } else if (valid) {
        writeStdout('Webhook signature verified');
      } else {
        writeStderr('Webhook signature verification failed');
      }
      return valid ? 0 : 1;
    },
  },
];

function formatGlobalHelp(version: string): string {
  const lines = [
    `agentport CLI v${version}`,
    '',
    'Usage:',
    '  agentport <command> [options]',
    '',
    'Commands:',
    ...COMMANDS.map((cmd) => `  ${cmd.path.join(' ').padEnd(18)} ${cmd.summary}`),
    '',
    'Global Options:',
    '  --url <url>        服务端地址（优先于 AGENTPORT_URL 与配置文件）',
    '  --token <atk_...>  API token（优先于 AGENTPORT_TOKEN 与配置文件）',
    '  --profile <name>   使用的配置 profile',
    '  --json             以 JSON / NDJSON 格式输出结果到 stdout',
    '  -h, --help         显示帮助信息',
    '  -v, --version      显示版本号',
  ];
  return lines.join('\n');
}

function matchCommand(argv: readonly string[]): {
  command: CommandSpec | null;
  remainingArgv: string[];
  hasJsonFlag: boolean;
} {
  const positionals: { index: number; value: string }[] = [];
  let hasJsonFlag = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg === '--') break;
    if (arg === '--json') {
      hasJsonFlag = true;
      continue;
    }
    if (arg.startsWith('-')) {
      const eq = arg.indexOf('=');
      if (eq === -1 && GLOBAL_VALUE_FLAGS.has(arg)) {
        i += 1;
      }
      continue;
    }
    positionals.push({ index: i, value: arg });
    if (positionals.length >= 2) break;
  }

  const two = positionals.slice(0, 2).map((p) => p.value);
  const one = positionals.slice(0, 1).map((p) => p.value);
  const matched =
    COMMANDS.find((c) => c.path.length === 2 && c.path[0] === two[0] && c.path[1] === two[1]) ??
    COMMANDS.find((c) => c.path.length === 1 && c.path[0] === one[0]) ??
    null;

  if (!matched) {
    return { command: null, remainingArgv: [...argv], hasJsonFlag };
  }

  const removeIndices = new Set(positionals.slice(0, matched.path.length).map((p) => p.index));
  const remainingArgv = argv.filter((_, idx) => !removeIndices.has(idx));
  return { command: matched, remainingArgv, hasJsonFlag };
}

export async function runCli(argv: readonly string[]): Promise<number> {
  const { command, remainingArgv, hasJsonFlag } = matchCommand(argv);
  const defaultJson = isJsonOutput(hasJsonFlag);

  try {
    if (!command) {
      const { values } = parseArgs({
        args: [...argv],
        options: GLOBAL_OPTIONS,
        allowPositionals: true,
        strict: false,
      });
      const version = await readCliVersion();
      if (boolOpt(values, 'version')) {
        if (isJsonOutput(boolOpt(values, 'json'))) printJson({ version });
        else writeStdout(version);
        return 0;
      }
      if (boolOpt(values, 'help') || argv.length === 0) {
        writeStdout(formatGlobalHelp(version));
        return 0;
      }
      throw new Error(`未知命令: ${argv[0]}（运行 \`agentport --help\` 查看全部命令）`);
    }

    const { values, positionals } = parseArgs({
      args: remainingArgv,
      options: { ...GLOBAL_OPTIONS, ...command.options },
      allowPositionals: true,
      strict: true,
    });

    const json = isJsonOutput(boolOpt(values, 'json'));
    if (boolOpt(values, 'help')) {
      writeStdout(`${command.usage}\n\n${command.summary}`);
      return 0;
    }

    return await command.run({ values, positionals, json });
  } catch (err) {
    printError(err, defaultJson);
    return 1;
  }
}
