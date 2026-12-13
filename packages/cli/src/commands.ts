import { parseArgs, type ParseArgsConfig } from 'node:util';

import { AgentportClient, signWebhookPayload, verifyWebhookSignature, WEBHOOK_SIGNATURE_HEADER } from '@agentport/sdk';
import { runStatusSchema, webhookEventTypeSchema } from '@agentport/shared';

import {
  DEFAULT_PROFILE,
  maskToken,
  normalizeServerUrl,
  readCliConfig,
  resolveAuth,
  resolveCliVersion,
  resolveConfigPath,
  writeCliConfig,
} from './config.js';
import {
  createRunEventRenderer,
  downloadRunOutputs,
  errOut,
  finalizeRunWatchOutput,
  fmtCost,
  fmtNum,
  isJson,
  out,
  outKv,
  outPage,
  printError,
  printJson,
  printNdjson,
  printRunDetail,
  printTable,
  readFlexibleTextInput,
  readMessageInput,
  resolveDownloadTarget,
  streamRunToOutput,
  writeStreamToFile,
  writeStreamToStdout,
} from './io.js';

type OptionDefs = NonNullable<ParseArgsConfig['options']>;
interface Ctx {
  args: readonly string[];
  s: (key: string) => string | undefined;
  b: (key: string) => boolean;
  arr: (key: string) => string[];
  json: boolean;
  arg: (usage?: string) => string;
  pair: (usage?: string) => [string, string];
  msgPair: (usage?: string) => Promise<[string, string]>;
}
interface CommandSpec {
  path: readonly string[];
  usage: string;
  summary: string;
  options: OptionDefs;
  run: (ctx: Ctx) => Promise<number | void>;
}

const parseOpts = (spec?: string): OptionDefs =>
  Object.fromEntries(
    (spec ? spec.split(',') : []).map((raw) =>
      raw.endsWith('?')
        ? [raw.slice(0, -1), { type: 'boolean' }]
        : raw.endsWith('*')
          ? [raw.slice(0, -1), { type: 'string', multiple: true }]
          : [raw, { type: 'string' }],
    ),
  ) as OptionDefs;

async function loadCfg() {
  const configPath = resolveConfigPath();
  return { configPath, config: await readCliConfig(configPath) };
}

function clientTransportOpts(s: Ctx['s']) {
  const timeoutMs = parseIntOpt(s('timeout'), '--timeout', 1);
  const maxRetries = parseIntOpt(s('max-retries'), '--max-retries', 0);
  return {
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(maxRetries !== undefined ? { maxRetries } : {}),
  };
}

async function createClient(s: Ctx['s']): Promise<AgentportClient> {
  const { configPath, config } = await loadCfg();
  const auth = resolveAuth({ url: s('url'), token: s('token'), profile: s('profile'), config, configPath });
  return new AgentportClient({ baseUrl: auth.url, apiKey: auth.token, ...clientTransportOpts(s) });
}

const cmd = (
  name: string,
  argUsage: string,
  summary: string,
  run: (ctx: Ctx) => Promise<number | void>,
  optSpec?: string,
): CommandSpec => ({
  path: name.split(' '),
  usage: argUsage ? `agentport ${name} ${argUsage}` : `agentport ${name}`,
  summary,
  options: parseOpts(optSpec),
  run,
});

const apiCmd = (
  name: string,
  argUsage: string,
  summary: string,
  run: (ctx: Ctx & { c: AgentportClient }) => Promise<number | void>,
  optSpec?: string,
): CommandSpec => cmd(name, argUsage, summary, async (ctx) => run({ ...ctx, c: await createClient(ctx.s) }), optSpec);

const GLOBAL_OPTIONS: OptionDefs = {
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
  ...parseOpts('json?,url,token,profile,timeout,max-retries'),
};
const GLOBAL_VALUE_FLAGS = new Set(['--url', '--token', '--profile', '--timeout', '--max-retries']);

function parseIntOpt(raw: string | undefined, name: string, min: 0 | 1): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < min) {
    throw new Error(`${name} 必须是${min === 1 ? '正整数' : '非负整数'}`);
  }
  return parsed;
}

function parseCsvList<T extends string>(
  raw: string | undefined,
  allowed: readonly T[],
  errorOf: (bad: string) => string,
): T[] | undefined {
  if (!raw?.trim()) return undefined;
  const items: T[] = [];
  for (const item of raw
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean)) {
    if (!(allowed as readonly string[]).includes(item)) throw new Error(errorOf(item));
    items.push(item as T);
  }
  return items.length ? items : undefined;
}

function parseMetadata(entries: readonly string[]): Record<string, string> | undefined {
  if (!entries.length) return undefined;
  const res: Record<string, string> = {};
  for (const entry of entries) {
    const eq = entry.indexOf('=');
    if (eq <= 0) throw new Error(`无效的 --metadata 参数 "${entry}"，格式应为 key=value`);
    const key = entry.slice(0, eq).trim();
    if (!key) throw new Error(`无效的 --metadata 参数 "${entry}"，键名不能为空`);
    res[key] = entry.slice(eq + 1);
  }
  return res;
}

const randomWebhookSecret = () =>
  `whsec_${Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, '0')).join('')}`;

const readCliVersion = () => resolveCliVersion(import.meta.url);

async function withSignal<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ac = new AbortController();
  const abort = () => ac.abort();
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, abort);
  try {
    return await fn(ac.signal);
  } finally {
    for (const sig of ['SIGINT', 'SIGTERM'] as const) process.off(sig, abort);
  }
}

const parseExpandOpt = (raw: string | undefined) =>
  parseCsvList(
    raw,
    ['messages', 'outputs'] as const,
    (x) => `不支持的 --expand 字段 "${x}"，仅允许 messages 或 outputs`,
  );

const COMMANDS: readonly CommandSpec[] = [
  cmd(
    'login',
    '--url <url> --token <atk_...> [--profile <name>] [--no-verify]',
    '校验连通与 API token 并写入本地凭证配置 (0600)',
    async ({ s, b, json }) => {
      const rawUrl = s('url') || process.env.AGENTPORT_URL?.trim();
      const rawToken = s('token') || process.env.AGENTPORT_TOKEN?.trim();
      if (!rawUrl || !rawToken) throw new Error('login 需要提供 --url <url> 与 --token <atk_...>');
      const url = normalizeServerUrl(rawUrl);
      const token = rawToken.trim();
      const profile = s('profile')?.trim() || DEFAULT_PROFILE;
      const noVerify = b('no-verify');
      if (!noVerify)
        await new AgentportClient({ baseUrl: url, apiKey: token, ...clientTransportOpts(s) }).agents.list({ limit: 1 });
      const { configPath, config } = await loadCfg();
      config.activeProfile = profile;
      config.profiles[profile] = { url, token };
      await writeCliConfig(config, configPath);
      if (json) return printJson({ ok: true, profile, url, configPath, verified: !noVerify });
      errOut(`已登录 profile "${profile}" (${url})${noVerify ? ' [跳过校验]' : ' [已校验]'}`);
      errOut(`配置已保存至 ${configPath} (0600)`);
    },
    'no-verify?',
  ),
  cmd('config list', '', '列出已保存的配置 profiles（脱敏显示 token）', async ({ json }) => {
    const { configPath, config } = await loadCfg();
    const profiles = Object.entries(config.profiles).map(([name, e]) => ({
      name,
      active: name === config.activeProfile,
      url: e.url,
      token: maskToken(e.token),
    }));
    const rows = profiles.map((e) => [e.name, e.active ? '*' : '', e.url, e.token]);
    if (json) printJson({ configPath, activeProfile: config.activeProfile, profiles });
    else printTable('PROFILE ACTIVE URL TOKEN', rows);
  }),
  cmd('config use', '<profile>', '切换当前激活的配置 profile', async ({ arg, json }) => {
    const target = arg();
    const { configPath, config } = await loadCfg();
    if (!config.profiles[target]) throw new Error(`profile "${target}" 不存在（配置路径: ${configPath}）`);
    config.activeProfile = target;
    await writeCliConfig(config, configPath);
    if (json) printJson({ ok: true, activeProfile: target, configPath });
    else errOut(`当前激活 profile 已切换为 "${target}"`);
  }),
  cmd('config path', '', '打印当前配置文件路径', async ({ json }) => {
    const path = resolveConfigPath();
    if (json) printJson({ path });
    else out(path);
  }),
  apiCmd(
    'agents list',
    '[--limit <n>] [--cursor <c>] [--all]',
    '列出当前 API token 可访问的已启用专家',
    async ({ s, b, json, c }) => {
      const query = { limit: parseIntOpt(s('limit'), '--limit', 1), cursor: s('cursor') };
      const page = b('all')
        ? await withSignal(async (signal) => {
            const items = [];
            for await (const item of c.agents.listAutoPaging(query, { signal })) items.push(item);
            return { items, nextCursor: null };
          })
        : await c.agents.list(query);
      outPage(page, json, 'ID SLUG NAME ROLE UPDATED', (a) => [a.id, a.slug, a.name, a.role, a.updatedAt]);
    },
    'limit,cursor,all?',
  ),
  apiCmd(
    'agents trial',
    '<agentId> --prompt <text> [--prompt-file <path|->] [--conversation <id>] [--metadata k=v] [--output-dir <dir>] [--idempotency-key <k>] [--poll-interval <ms>]',
    '一步试跑专家并流式输出文本、工具进度与产出文件列表（支持 --output-dir 自动下载）',
    async ({ args, s, arr, json, c }) => {
      const [agentId, message] = await readFlexibleTextInput({
        args,
        flagValue: s('prompt'),
        flagName: '--prompt',
        fileOpt: s('prompt-file'),
        fileFlagName: '--prompt-file',
        usage: 'agentport agents trial <agentId> --prompt "<text>" [--output-dir <dir>] [options]',
        allowStdinPipe: true,
      });
      const timeoutMs = parseIntOpt(s('timeout'), '--timeout', 1);
      const pollIntervalMs = parseIntOpt(s('poll-interval'), '--poll-interval', 1);
      const metadata = parseMetadata(arr('metadata'));
      const conversationId = s('conversation');
      const outputDir = s('output-dir');
      const renderer = createRunEventRenderer(json);
      return withSignal(async (signal) => {
        const { run } = await c.runs.createAndWait(
          {
            agentId,
            message,
            ...(conversationId !== undefined ? { conversationId } : {}),
            ...(metadata !== undefined ? { metadata } : {}),
          },
          {
            idempotencyKey: s('idempotency-key'),
            expand: ['outputs'],
            timeoutMs,
            pollIntervalMs,
            signal,
            onAccepted: ({ data, requestId, idempotencyKey, replayed }) => {
              if (json) printNdjson({ type: 'accepted', ...data, requestId, idempotencyKey, replayed });
              else
                errOut(
                  `Trial run ${data.runId} (${data.status}) [agent=${agentId}, conversation=${data.conversationId}]`,
                );
            },
            onEvent: renderer.onEvent,
          },
        );
        const downloaded =
          outputDir && run.outputs?.length
            ? await downloadRunOutputs(c, run.id, run.outputs, outputDir, json, signal)
            : [];
        return finalizeRunWatchOutput(run, downloaded, renderer, json);
      });
    },
    'prompt,prompt-file,conversation,metadata*,output-dir,idempotency-key,poll-interval',
  ),
  apiCmd(
    'runs create',
    '<agentId> [<message>] [--message-file <path|->] [--conversation <id>] [--metadata k=v] [--idempotency-key <k>] [--stream | --wait] [--expand messages,outputs] [--poll-interval <ms>]',
    '发起一次专家运行（自动携带 Idempotency-Key）',
    async ({ s, b, arr, msgPair, json, c }) => {
      const [agentId, message] = await msgPair(
        'agentport runs create <agentId> [<message> | --message-file <path|->] [options]',
      );
      const stream = b('stream');
      const wait = b('wait');
      if (stream && wait) throw new Error('--stream 与 --wait 不能同时使用');
      const expand = parseExpandOpt(s('expand'));
      const timeoutMs = parseIntOpt(s('timeout'), '--timeout', 1);
      const pollIntervalMs = parseIntOpt(s('poll-interval'), '--poll-interval', 1);
      const metadata = parseMetadata(arr('metadata'));
      const conversationId = s('conversation');
      const { data, requestId, idempotencyKey, replayed } = await c.runs.create(
        {
          agentId,
          message,
          ...(conversationId !== undefined ? { conversationId } : {}),
          ...(metadata !== undefined ? { metadata } : {}),
        },
        { idempotencyKey: s('idempotency-key') },
      );
      const summary = { ...data, requestId, idempotencyKey, replayed };
      if (wait) {
        if (!json)
          errOut(`Run ${data.runId} (${data.status}) [conversation=${data.conversationId}, replayed=${replayed}]`);
        const run = await withSignal((signal) =>
          c.runs.wait(data.runId, { expand, timeoutMs, pollIntervalMs, signal }),
        );
        printRunDetail(run, json);
        return run.status === 'succeeded' ? 0 : 1;
      }
      if (!stream) {
        const { runId, conversationId: cid, status } = data;
        return outKv(summary, json, {
          runId,
          conversationId: cid,
          status,
          idempotencyKey,
          replayed: String(replayed),
          requestId: requestId ?? '-',
        });
      }
      if (json) printNdjson({ type: 'accepted', ...summary });
      else errOut(`Run ${data.runId} (${data.status}) [conversation=${data.conversationId}, replayed=${replayed}]`);
      return withSignal((signal) => streamRunToOutput(c.runs.streamEvents(data.runId, { signal }), json));
    },
    'message-file,conversation,metadata*,idempotency-key,stream?,wait?,expand,poll-interval',
  ),
  apiCmd(
    'runs list',
    '[--agent <id>] [--conversation <id>] [--status <s>] [--limit <n>] [--cursor <c>] [--all]',
    '分页列出运行记录',
    async ({ s, b, json, c }) => {
      const rawStatus = s('status');
      const parsed = rawStatus !== undefined ? runStatusSchema.safeParse(rawStatus) : undefined;
      if (parsed && !parsed.success) {
        throw new Error(`无效的 --status "${rawStatus}"，可选: ${runStatusSchema.options.join(', ')}`);
      }
      const query = {
        agentId: s('agent'),
        conversationId: s('conversation'),
        status: parsed?.data,
        limit: parseIntOpt(s('limit'), '--limit', 1),
        cursor: s('cursor'),
      };
      const page = b('all')
        ? await withSignal(async (signal) => {
            const items = [];
            for await (const item of c.runs.listAutoPaging(query, { signal })) items.push(item);
            return { items, nextCursor: null };
          })
        : await c.runs.list(query);
      const row = (r: (typeof page.items)[number]) => [
        r.id,
        r.agentId,
        r.status,
        fmtNum(r.turns),
        fmtCost(r.costUsd),
        r.createdAt,
      ];
      outPage(page, json, 'ID AGENT STATUS TURNS COST_USD CREATED', row);
    },
    'agent,conversation,status,limit,cursor,all?',
  ),
  apiCmd(
    'runs get',
    '<runId> [--expand messages,outputs]',
    '查询单次运行详情（可选展开消息与产出清单）',
    async ({ s, arg, json, c }) => {
      const run = await c.runs.get(arg(), { expand: parseExpandOpt(s('expand')) });
      printRunDetail(run, json);
    },
    'expand',
  ),
  apiCmd(
    'runs wait',
    '<runId> [--expand messages,outputs] [--timeout <ms>] [--poll-interval <ms>]',
    '等待运行到达终态并返回最终结果',
    async ({ s, arg, json, c }) => {
      const run = await withSignal((signal) =>
        c.runs.wait(arg(), {
          expand: parseExpandOpt(s('expand')),
          timeoutMs: parseIntOpt(s('timeout'), '--timeout', 1),
          pollIntervalMs: parseIntOpt(s('poll-interval'), '--poll-interval', 1),
          signal,
        }),
      );
      printRunDetail(run, json);
      return run.status === 'succeeded' ? 0 : 1;
    },
    'expand,poll-interval',
  ),
  apiCmd(
    'runs download',
    '<runId> <path> [--out <file|->]',
    '流式下载运行产物文件（支持 --out <path|-> 写入文件或 stdout）',
    async ({ s, b, pair, json, c }) => {
      const [runId, remotePath] = pair();
      const outOpt = s('out');
      if (outOpt === '-' && b('json')) throw new Error('--out - 不能与 --json 同时使用');
      return withSignal(async (signal) => {
        const res = await c.runs.downloadOutputStream(runId, remotePath, { signal });
        if (outOpt === '-') {
          await writeStreamToStdout(res.stream);
          return 0;
        }
        const outPath = await resolveDownloadTarget(outOpt, res.filename, remotePath);
        const bytes = await writeStreamToFile(res.stream, outPath);
        if (json)
          printJson({ runId, path: remotePath, outPath, bytes, contentType: res.contentType, filename: res.filename });
        else errOut(`已保存 ${outPath} (${bytes} bytes, ${res.contentType})`);
        return 0;
      });
    },
    'out',
  ),
  apiCmd('runs cancel', '<runId>', '取消正在排队或运行中的运行', async ({ arg, json, c }) => {
    const res = await c.runs.cancel(arg());
    outKv(res, json, { id: res.id, status: res.status, cancelled: String(res.cancelled) });
  }),
  apiCmd(
    'runs instruct',
    '<runId> [<message>] [--message-file <path|->] [--idempotency-key <k>]',
    '向进行中的运行追加指令（自动携带 Idempotency-Key）',
    async ({ s, msgPair, json, c }) => {
      const [runId, msg] = await msgPair('agentport runs instruct <runId> [<message> | --message-file <path|->]');
      const { data, requestId, idempotencyKey, replayed } = await c.runs.addInstruction(runId, msg, {
        idempotencyKey: s('idempotency-key'),
      });
      const summary = { ...data, requestId, idempotencyKey, replayed };
      outKv(summary, json, {
        id: data.id,
        runId: data.runId,
        createdAt: data.createdAt,
        idempotencyKey,
        replayed: String(replayed),
        requestId: requestId ?? '-',
      });
    },
    'message-file,idempotency-key',
  ),
  apiCmd(
    'runs logs',
    '<runId> [--last-event-id <id>]',
    '实时订阅并流式输出运行 SSE 事件（支持断线 Last-Event-ID 续传）',
    async ({ s, arg, json, c }) =>
      withSignal((signal) =>
        streamRunToOutput(c.runs.streamEvents(arg(), { lastEventId: s('last-event-id'), signal }), json),
      ),
    'last-event-id',
  ),
  apiCmd(
    'runs watch',
    '<runId> [--last-event-id <id>] [--save-outputs <dir>] [--timeout <ms>] [--poll-interval <ms>]',
    '实时订阅并人性化渲染运行进度，结束后可选自动下载全部产出文件',
    async ({ s, arg, json, c }) => {
      const runId = arg();
      const saveDir = s('save-outputs');
      const timeoutMs = parseIntOpt(s('timeout'), '--timeout', 1);
      const pollIntervalMs = parseIntOpt(s('poll-interval'), '--poll-interval', 1);
      const renderer = createRunEventRenderer(json);
      return withSignal(async (signal) => {
        const run = await c.runs.wait(runId, {
          expand: ['outputs'],
          lastEventId: s('last-event-id'),
          timeoutMs,
          pollIntervalMs,
          signal,
          onEvent: renderer.onEvent,
        });
        const downloaded =
          saveDir && run.outputs?.length ? await downloadRunOutputs(c, run.id, run.outputs, saveDir, json, signal) : [];
        return finalizeRunWatchOutput(run, downloaded, renderer, json);
      });
    },
    'last-event-id,save-outputs,poll-interval',
  ),
  apiCmd(
    'runs steer',
    '<runId> [--message <text> | <message> | --message-file <path|->] [--idempotency-key <k>]',
    '向进行中的运行发送引导指令（支持 --message 与 stdin 管道输入）',
    async ({ args, s, json, c }) => {
      const [runId, msg] = await readFlexibleTextInput({
        args,
        flagValue: s('message'),
        flagName: '--message',
        fileOpt: s('message-file'),
        fileFlagName: '--message-file',
        usage: 'agentport runs steer <runId> --message "<text>" [--idempotency-key <k>]',
        allowStdinPipe: true,
      });
      const { data, requestId, idempotencyKey, replayed } = await c.runs.steer(runId, msg, {
        idempotencyKey: s('idempotency-key'),
      });
      const summary = { ...data, requestId, idempotencyKey, replayed };
      outKv(summary, json, {
        id: data.id,
        runId: data.runId,
        createdAt: data.createdAt,
        idempotencyKey,
        replayed: String(replayed),
        requestId: requestId ?? '-',
      });
    },
    'message,message-file,idempotency-key',
  ),
  apiCmd(
    'listen',
    '--forward-to <url> [--events <csv>] [--secret <whsec_...>]',
    '订阅平台实时 Webhook 事件流并签名转发到本地 HTTP 端点',
    async ({ s, json, c }) => {
      const rawForwardTo = s('forward-to');
      if (!rawForwardTo) {
        throw new Error('用法: agentport listen --forward-to <url> [--events <csv>] [--secret <whsec_...>]');
      }
      const forwardTo = normalizeServerUrl(rawForwardTo);
      const events = parseCsvList(
        s('events'),
        webhookEventTypeSchema.options,
        (x) => `不支持的事件类型 "${x}"，可选: ${webhookEventTypeSchema.options.join(', ')}`,
      );
      const provided = s('secret')?.trim();
      const secret = provided || randomWebhookSecret();
      const userAgent = `Agentport-CLI/${await readCliVersion()}`;
      errOut(`Ready! Forwarding events to ${forwardTo}`);
      if (!provided) errOut(`Signing secret (ephemeral): ${secret}`);
      if (events?.length) errOut(`Filtering events: ${events.join(', ')}`);

      const LISTEN_CONCURRENCY = 8;
      await withSignal(async (signal) => {
        const inFlight = new Set<Promise<void>>();
        const forwardEvent = async (ev: { eventId: string; eventType: string; payload: string }) => {
          const sig = await signWebhookPayload([secret], Math.floor(Date.now() / 1000), ev.payload);
          const t0 = performance.now();
          let status: number | null = null;
          let error: string | undefined;
          let res: Response | undefined;
          try {
            res = await fetch(forwardTo, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'user-agent': userAgent,
                'X-Agentport-Event': ev.eventType,
                'X-Agentport-Delivery': ev.eventId,
                [WEBHOOK_SIGNATURE_HEADER]: sig,
              },
              body: ev.payload,
              signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
            });
            status = res.status;
          } catch (err) {
            if (signal.aborted) return;
            error = err instanceof Error ? err.message : String(err);
          } finally {
            await res?.body?.cancel().catch(() => undefined);
          }
          const latencyMs = Math.round(performance.now() - t0);
          if (json) printNdjson({ eventId: ev.eventId, eventType: ev.eventType, status, latencyMs, error });
          else {
            const st = status !== null ? `HTTP ${status}` : `ERROR (${error ?? 'failed'})`;
            out(`${new Date().toISOString()}  ${ev.eventType}  ${ev.eventId}  -> ${st} (${latencyMs}ms)`);
          }
        };

        try {
          for await (const ev of c.events.stream({ events, signal })) {
            if (signal.aborted) break;
            while (inFlight.size >= LISTEN_CONCURRENCY) await Promise.race(inFlight);
            if (signal.aborted) break;
            const task = forwardEvent(ev).finally(() => {
              inFlight.delete(task);
            });
            inFlight.add(task);
          }
        } finally {
          await Promise.allSettled(inFlight);
        }
      });
    },
    'forward-to,events,secret',
  ),
  cmd(
    'webhooks verify',
    '--secret <whsec_...> --header <Agentport-Signature> --file <path>',
    '离线验证 Webhook 请求体与 Agentport-Signature 签名头',
    async ({ s, arr, json }) => {
      const secrets = arr('secret').filter(Boolean);
      const header = s('header');
      const filePath = s('file');
      const toleranceSeconds = parseIntOpt(s('tolerance'), '--tolerance', 0);
      if (!secrets.length || !header || !filePath) {
        throw new Error('用法: agentport webhooks verify --secret <whsec_...> --header <sig> --file <path|->');
      }
      const rawBody = filePath === '-' ? await Bun.stdin.text() : await Bun.file(filePath).text();
      const valid = await verifyWebhookSignature(
        secrets,
        header,
        rawBody,
        toleranceSeconds !== undefined ? { toleranceSeconds } : undefined,
      );
      if (json) printJson({ valid });
      else if (valid) out('Webhook signature verified');
      else errOut('Webhook signature verification failed');
      return valid ? 0 : 1;
    },
    'secret*,header,file,tolerance',
  ),
];

const serializeOptions = (options: OptionDefs) =>
  Object.entries(options).map(([name, def]) => ({
    name,
    ...(def.short ? { short: def.short } : {}),
    type: def.type,
    multiple: def.multiple === true,
  }));

const serializeCommand = (c: CommandSpec) => ({
  name: c.path.join(' '),
  path: [...c.path],
  usage: c.usage,
  summary: c.summary,
  options: serializeOptions(c.options),
});

const formatGlobalHelp = (version: string) =>
  `agentport CLI v${version}\n\nUsage:\n  agentport <command> [options]\n\nCommands:\n${COMMANDS.map((c) => `  ${c.path.join(' ').padEnd(18)} ${c.summary}`).join('\n')}\n\nGlobal Options:\n  --url <url>        服务端地址（优先于 AGENTPORT_URL 与配置文件）\n  --token <atk_...>  API token（优先于 AGENTPORT_TOKEN 与配置文件）\n  --profile <name>   使用的配置 profile\n  --timeout <ms>     请求或等待超时时间（毫秒，正整数）\n  --max-retries <n>  可重试请求最大重试次数（非负整数）\n  --json             以 JSON / NDJSON 格式输出结果到 stdout（与 --help 联用输出命令结构）\n  -h, --help         显示帮助信息\n  -v, --version      显示版本号`;

function matchCommand(argv: readonly string[]) {
  const pos: { i: number; v: string }[] = [];
  let hasJson = false;
  for (let i = 0; i < argv.length && pos.length < 2; i += 1) {
    const a = argv[i];
    if (!a || a === '--') break;
    if (a === '--json') hasJson = true;
    else if (a.startsWith('-')) {
      if (!a.includes('=') && GLOBAL_VALUE_FLAGS.has(a)) i += 1;
    } else pos.push({ i, v: a });
  }
  const matched =
    COMMANDS.find((c) => c.path.length === 2 && c.path[0] === pos[0]?.v && c.path[1] === pos[1]?.v) ??
    COMMANDS.find((c) => c.path.length === 1 && c.path[0] === pos[0]?.v) ??
    null;
  if (!matched) return { command: null, remainingArgv: [...argv], hasJson };
  const drop = new Set(pos.slice(0, matched.path.length).map((p) => p.i));
  return { command: matched, remainingArgv: argv.filter((_, i) => !drop.has(i)), hasJson };
}

export async function runCli(argv: readonly string[]): Promise<number> {
  const { command, remainingArgv, hasJson } = matchCommand(argv);
  const defaultJson = isJson(hasJson);
  try {
    if (!command) {
      const { values, positionals } = parseArgs({
        args: [...argv],
        options: GLOBAL_OPTIONS,
        allowPositionals: true,
        strict: false,
      });
      const version = await readCliVersion();
      if (values.version === true) {
        if (isJson(values.json === true)) printJson({ version });
        else out(version);
        return 0;
      }
      if (values.help === true || !argv.length) {
        if (values.json === true) {
          const group = positionals[0];
          const scoped = group ? COMMANDS.filter((c) => c.path[0] === group) : COMMANDS;
          printJson({
            name: 'agentport',
            version,
            globalOptions: serializeOptions(GLOBAL_OPTIONS),
            commands: (scoped.length ? scoped : COMMANDS).map(serializeCommand),
          });
        } else {
          out(formatGlobalHelp(version));
        }
        return 0;
      }
      throw new Error(`未知命令: ${argv[0]}（运行 \`agentport --help\` 查看全部命令）`);
    }
    const { values, positionals: args } = parseArgs({
      args: remainingArgv,
      options: { ...GLOBAL_OPTIONS, ...command.options },
      allowPositionals: true,
      strict: true,
    });
    const json = isJson(values.json === true);
    if (values.help === true) {
      if (values.json === true) {
        printJson({
          ...serializeCommand(command),
          globalOptions: serializeOptions(GLOBAL_OPTIONS),
        });
      } else {
        out(`${command.usage}\n\n${command.summary}`);
      }
      return 0;
    }
    const s = (k: string) => (typeof values[k] === 'string' ? values[k] : undefined);
    return (
      (await command.run({
        args,
        s,
        b: (k) => values[k] === true,
        arr: (k) => {
          const v = values[k];
          return typeof v === 'string'
            ? [v]
            : Array.isArray(v)
              ? v.filter((x): x is string => typeof x === 'string')
              : [];
        },
        json,
        arg: (u = command.usage) => {
          const v = args[0]?.trim();
          if (!v) throw new Error(`用法: ${u}`);
          return v;
        },
        pair: (u = command.usage) => {
          const [first, ...rest] = args;
          const msg = rest.join(' ');
          if (!first || !msg) throw new Error(`用法: ${u}`);
          return [first, msg];
        },
        msgPair: (u = command.usage) => readMessageInput(args, s('message-file'), u),
      })) ?? 0
    );
  } catch (err) {
    printError(err, defaultJson);
    return 1;
  }
}
