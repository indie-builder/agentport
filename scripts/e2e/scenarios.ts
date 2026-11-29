import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { channelCurrentBody } from './fake-anthropic.js';
import type { StackContext } from './infra.js';
import { assert, fail, info, logStep, pollUntil, run } from './proc.js';

type ChannelEvent = {
  type: string;
  runId?: string;
  agentId?: string;
  status?: string;
  message?: { id: string; kind: string; body: string; runId: string | null; seq: number };
};

function openEventStream(url: string, cookie: string, signal: AbortSignal) {
  const events: ChannelEvent[] = [],
    ready = Promise.withResolvers<void>();
  void (async () => {
    const res = await fetch(url, { headers: { cookie, accept: 'text/event-stream' }, signal });
    if (!res.ok)
      return ready.reject(new Error(`频道 SSE 建立失败：HTTP ${res.status} ${await res.text()}`));
    ready.resolve();
    const reader = res.body?.getReader(),
      decoder = new TextDecoder();
    for (let buf = ''; reader; ) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) {
        for (const l of buf.slice(0, i).split('\n'))
          if (l.startsWith('data: '))
            try {
              events.push(JSON.parse(l.slice(6)) as ChannelEvent);
            } catch {}
        buf = buf.slice(i + 2);
      }
    }
  })().catch((err: unknown) => {
    if (!signal.aborted) ready.reject(err);
  });
  return {
    events,
    ready: ready.promise,
    waitFor: (label: string, pred: (e: ChannelEvent) => boolean) =>
      events.find(pred)
        ? Promise.resolve(events.find(pred) as ChannelEvent)
        : pollUntil(label, 180_000, async () => events.find(pred), signal),
  };
}

export function runBrowserE2e(
  ctx: StackContext,
  env: Record<string, string>,
  extraArgs: string[],
): Promise<number> {
  const { config } = ctx;
  config.abort.signal.throwIfAborted();
  const cfg = config.executionMode
    ? 'e2e.execution.config.ts'
    : config.suiteMode
      ? 'e2e.config.ts'
      : 'e2e.channels.config.ts';
  return new Promise((resolve, reject) => {
    const execEnv = config.executionMode
      ? {
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${ctx.fakePort}`,
          ANTHROPIC_AUTH_TOKEN: config.executionToken,
          ANTHROPIC_API_KEY: '',
        }
      : {};
    const args = [
      join(config.repo, 'node_modules/e2e/dist/cli/bin.js'),
      'run',
      '--config',
      cfg,
      '--reporter',
      'list',
      ...(config.executionMode ? ['--output', config.executionOutput, '--no-cache'] : []),
      ...extraArgs,
    ];
    const child = spawn('node', args, {
      cwd: config.repo,
      env: { ...process.env, ...env, ...execEnv },
      stdio: 'inherit',
      detached: config.executionMode,
    });
    if (config.executionMode) ctx.browserProcess = child;
    const finish = (fn: () => void) => {
      clearTimeout(timer);
      config.abort.signal.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = () => finish(() => reject(config.abort.signal.reason));
    config.abort.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(() => reject(new Error('浏览器 E2E 超过 30 分钟')));
    }, 1_800_000);
    child.once('error', (err) => finish(() => reject(err)));
    child.once('close', (c) => finish(() => resolve(c ?? 1)));
  });
}

export async function runAssertScenario(ctx: StackContext, startedAt: number): Promise<void> {
  const { baseUrl, redis, dbClient, workspacesDir, config } = ctx,
    fakeModel = ctx.fake ?? fail('假模型未启动');

  logStep('HTTP 登录并创建智能体、频道、绑定');
  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: config.adminUser, password: config.adminPassword }),
  });
  assert(login.status === 200, `管理员登录返回 200（实际 ${login.status}）`);
  const cookie = login.headers
    .getSetCookie()
    .map((v) => v.split(';')[0])
    .filter(Boolean)
    .join('; ');
  assert(cookie.includes('agentport_token='), '登录返回 agentport_token cookie');

  const reqJson = async <T>(
    method: string,
    path: string,
    expected: number,
    label: string,
    body?: unknown,
  ) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    assert(res.status === expected, `${label}返回 ${expected}（实际 ${res.status}：${text}）`);
    return (text ? JSON.parse(text) : null) as T;
  };

  const stamp = `${Date.now().toString(36)}-${crypto.getRandomValues(new Uint8Array(2)).toHex()}`;
  const agent = await reqJson<{ id: string; enabled: boolean; slug: string }>(
    'POST',
    '/api/agents',
    201,
    '创建智能体',
    {
      slug: `e2e-channel-${stamp}`,
      name: `E2E 频道智能体 ${stamp}`,
      systemPrompt: '你是频道验证智能体。收到消息后直接回复内容。',
    },
  );
  assert(agent.enabled === true, '智能体已启用');
  const channel = await reqJson<{ id: string }>('POST', '/api/channels', 201, '创建频道', {
    name: `E2E 频道 ${stamp}`,
  });
  assert(channel.id.startsWith('chn_'), `频道 ID 使用 TypeID：${channel.id}`);
  const bind = await reqJson<{ status: string }>(
    'POST',
    `/api/channels/${channel.id}/agents`,
    201,
    '绑定智能体',
    { agentId: agent.id },
  );
  assert(bind.status === 'active', '绑定状态为 active');

  logStep('建立频道 SSE，并等 Redis 订阅真正就绪');
  ctx.sseAbort = new AbortController();
  const stream = openEventStream(
    `${baseUrl}/api/channels/${channel.id}/events?after=0`,
    cookie,
    ctx.sseAbort.signal,
  );
  await stream.ready;
  const redisDb = new URL(redis.url).pathname.replace('/', '') || '0';
  await pollUntil(`频道 ${channel.id} 的 Redis 订阅连接`, 20_000, async () => {
    const res = await run(
      'docker',
      ['exec', redis.name, 'redis-cli', '-n', redisDb, 'client', 'list'],
      { repo: config.repo },
    );
    return res.code === 0 && res.stdout.includes(`name=channel-events:${channel.id}`);
  });
  info('频道 SSE 已订阅 channel:<id>:events');

  const sendTurn = async (label: string, body: string, excludeRunId?: string) => {
    const human = await reqJson<{ id: string; seq: number; kind: string }>(
      'POST',
      `/api/channels/${channel.id}/messages`,
      201,
      `${label}发送频道消息`,
      { body, mentions: [agent.id] },
    );
    const started = await stream.waitFor(
      `${label} run.started`,
      (e) => e.type === 'run.started' && e.agentId === agent.id && e.runId !== excludeRunId,
    );
    assert(started.runId !== undefined, `SSE 收到${label} run.started（${started.runId}）`);
    const modelReply = await pollUntil(`假模型收到${label}频道消息`, 60_000, async () =>
      fakeModel.messageRequests.find((r) => channelCurrentBody(r.prompt) === body),
    );
    info(`假模型${label}回复：${modelReply.reply}`);
    const agentEvt = await stream.waitFor(
      `${label} agent message.created`,
      (e) =>
        e.type === 'message.created' &&
        e.message?.kind === 'agent' &&
        e.message?.runId === started.runId,
    );
    assert(
      agentEvt.message?.body === modelReply.reply,
      `${label} agent 消息正文与假模型回复一致：${agentEvt.message?.body}`,
    );
    const finished = await stream.waitFor(
      `${label} run.finished`,
      (e) => e.type === 'run.finished' && e.runId === started.runId,
    );
    assert(
      finished.status === 'succeeded',
      `${label} run 终态 succeeded（实际 ${finished.status}）`,
    );
    return { human, runId: started.runId as string, reply: modelReply.reply };
  };

  logStep('第一次 @ 智能体');
  const firstBody = `E2E 第一条频道消息 ${stamp}`,
    turn1 = await sendTurn('第一次', firstBody);
  assert(turn1.human.kind === 'human', '第一条消息 kind=human');

  logStep('第一次 run 的记忆边界：容器只读挂载与提示词同源');
  const [sandbox1] = await dbClient.unsafe<
    { sandbox_id: string | null; conversation_id: string }[]
  >('select sandbox_id, conversation_id from agent_runs where id = $1', [turn1.runId]);
  const sandboxId1 = sandbox1?.sandbox_id ?? '';
  assert(sandboxId1 !== '', `第一条 run 记录 sandbox_id：${sandboxId1}`);
  const mounts1 = await run('docker', ['inspect', '--format', '{{json .Mounts}}', sandboxId1], {
    repo: config.repo,
  });
  assert(mounts1.code === 0, `docker inspect 读取运行容器挂载（${sandboxId1}）`);
  const memMount = (JSON.parse(mounts1.stdout) as Array<{ Destination: string; RW: boolean }>).find(
    (m) => m.Destination === '/mnt/agent-memory',
  );
  assert(
    memMount !== undefined && memMount.RW === false,
    `频道 run 的 /mnt/agent-memory 只读（RW=${String(memMount?.RW)}）`,
  );
  const claudeMd = await readFile(
    join(
      workspacesDir,
      agent.slug,
      'session-sandboxes',
      sandbox1?.conversation_id ?? '',
      'workspace',
      'CLAUDE.md',
    ),
    'utf8',
  );
  assert(
    claudeMd.includes('该目录本轮只读') &&
      !claudeMd.includes('主会话可用 `Read`、`Write`、`Edit` 访问'),
    '频道 run 的 CLAUDE.md 宣称记忆目录只读且不含可写记忆文案',
  );

  logStep('第二次 @ 同一智能体，验证 lane 复用');
  const secondBody = `E2E 第二条频道消息 ${stamp}`,
    turn2 = await sendTurn('第二次', secondBody, turn1.runId);

  logStep('数据库与 HTTP 断言');
  const runs = await dbClient.unsafe<
    Array<{
      id: string;
      conversation_id: string;
      agent_id: string;
      status: string;
      trigger: string;
      channel_id: string | null;
      channel_trigger_message_id: string | null;
      initiated_by: string | null;
    }>
  >(
    'select id, conversation_id, agent_id, status, trigger, channel_id, channel_trigger_message_id, initiated_by from agent_runs where channel_id = $1 order by created_at asc',
    [channel.id],
  );
  assert(runs.length === 2, `agent_runs 有两条频道 run（实际 ${runs.length}）`);
  const [run1, run2] = runs;
  assert(run1 !== undefined && run2 !== undefined, '两条 run 行都存在');

  const history = await reqJson<
    Array<{
      seq: number;
      kind: string;
      body: string;
      agentId: string | null;
      runId: string | null;
      sourceMessageId: string | null;
    }>
  >('GET', `/api/channels/${channel.id}/messages?limit=100`, 200, '读取频道时间线');
  const agentMsgs = history.filter((m) => m.kind === 'agent'),
    [m0, m1] = agentMsgs;
  const conversations = await dbClient.unsafe<{ id: string }[]>(
    'select id from conversations where channel_id = $1 and agent_id = $2',
    [channel.id, agent.id],
  );
  const binding = await dbClient.unsafe<{ conversation_id: string | null }[]>(
    'select conversation_id from channel_agent_bindings where channel_id = $1 and agent_id = $2',
    [channel.id, agent.id],
  );
  const mainReqs = fakeModel.messageRequests.filter((r) =>
      [firstBody, secondBody].includes(channelCurrentBody(r.prompt)),
    ),
    [req0, req1] = mainReqs;
  const badPaths = [
    ...new Set(
      fakeModel.requests
        .map((r) => r.path)
        .filter((p) => !['/v1/messages', '/v1/messages/count_tokens', '/v1/models'].includes(p)),
    ),
  ];

  const checks: Array<[boolean, string]> = [
    [
      run1.trigger === 'channel' && run1.channel_id === channel.id && run1.agent_id === agent.id,
      '第一条 run 元数据正确',
    ],
    [
      run1.conversation_id === run2.conversation_id && run1.initiated_by === 'bootstrap-admin',
      '两次 @ 复用同一 lane 且发起人为管理员',
    ],
    [
      run1.channel_trigger_message_id === turn1.human.id &&
        run2.channel_trigger_message_id === turn2.human.id,
      '两条 run 记录触发消息 ID',
    ],
    [run1.status === 'succeeded' && run2.status === 'succeeded', '两条 run 状态均为 succeeded'],
    [
      conversations.length === 1 &&
        conversations[0]?.id === run1.conversation_id &&
        binding[0]?.conversation_id === run1.conversation_id,
      'lane conversation 唯一且已绑定',
    ],
    [
      agentMsgs.length === 2 && m0?.body === turn1.reply && m1?.body === turn2.reply,
      '时间线两条回复正文正确',
    ],
    [
      m0?.agentId === agent.id &&
        m0?.runId === run1.id &&
        m1?.runId === run2.id &&
        m0.seq > turn1.human.seq &&
        m1.seq > turn2.human.seq,
      '回复关联与 seq 递增正确',
    ],
    [
      agentMsgs.every((m) => m.sourceMessageId !== null),
      '回复带 source_message_id 指向 lane messages',
    ],
    [
      mainReqs.length === 2 &&
        channelCurrentBody(req0?.prompt ?? '') === firstBody &&
        channelCurrentBody(req1?.prompt ?? '') === secondBody,
      `假模型收到两条对应频道主请求（总数 ${fakeModel.messageRequests.length}）`,
    ],
    [
      Boolean(req1?.prompt.startsWith('【频道上下文】') && req1?.prompt.includes(turn1.reply)),
      '第二条主请求以频道上下文开头并含第一轮回复',
    ],
    [
      badPaths.length === 0,
      `模型代理只转发允许的路径${badPaths.length ? `，意外路径：${badPaths.join(', ')}` : ''}`,
    ],
  ];
  for (const [ok, msg] of checks) assert(ok, msg);

  const sseTypes: Record<string, number> = {};
  for (const e of stream.events) sseTypes[e.type] = (sseTypes[e.type] ?? 0) + 1;
  console.log(
    `\n========== 频道模式端到端结果 ==========\nrun1: ${run1.id} status=${run1.status} trigger=${run1.trigger} conversation=${run1.conversation_id} body=${JSON.stringify(m0?.body)}\nrun2: ${run2.id} status=${run2.status} trigger=${run2.trigger} conversation=${run2.conversation_id} body=${JSON.stringify(m1?.body)}\nSSE: ${JSON.stringify(sseTypes)} 假模型请求: ${fakeModel.messageRequests.length}（主请求 ${mainReqs.length}） 耗时: ${((Date.now() - startedAt) / 1000).toFixed(1)}s\n=========================================\n全部断言通过`,
  );
}
