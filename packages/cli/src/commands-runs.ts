import type { ChatEvent } from '@agentport/sdk';
import { runStatusSchema } from '@agentport/shared';

import {
  boolOpt,
  type CommandSpec,
  createClientFromContext,
  createSignalController,
  parsePositiveIntOpt,
  stringArrayOpt,
  stringOpt,
} from './cli-helpers.js';
import {
  printJson,
  printKeyValues,
  printNdjson,
  printTable,
  writeStderr,
  writeStdout,
  writeStdoutRaw,
} from './output.js';

function parseMetadataEntries(entries: readonly string[]): Record<string, string> | undefined {
  if (entries.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const entry of entries) {
    const eq = entry.indexOf('=');
    if (eq <= 0) throw new Error(`无效的 --metadata 参数 "${entry}"，格式应为 key=value`);
    const key = entry.slice(0, eq).trim();
    const val = entry.slice(eq + 1);
    if (!key) throw new Error(`无效的 --metadata 参数 "${entry}"，键名不能为空`);
    out[key] = val;
  }
  return out;
}

function parseExpandOpt(raw: string | undefined): ('messages' | 'outputs')[] | undefined {
  if (!raw?.trim()) return undefined;
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const item of items) {
    if (item !== 'messages' && item !== 'outputs') {
      throw new Error(`不支持的 --expand 字段 "${item}"，仅允许 messages 或 outputs`);
    }
  }
  return items as ('messages' | 'outputs')[];
}

async function streamRunToOutput(
  stream: AsyncGenerator<{ id?: string | undefined; event: ChatEvent }>,
  json: boolean,
): Promise<number> {
  let streamedDelta = false;
  let exitCode = 0;

  for await (const item of stream) {
    if (json) {
      printNdjson(item);
      if (item.event.type === 'error' || item.event.type === 'run_unavailable') {
        exitCode = 1;
      }
      continue;
    }

    const ev = item.event;
    if (ev.type === 'text_delta') {
      writeStdoutRaw(ev.text);
      streamedDelta = true;
    } else if (ev.type === 'assistant_text') {
      if (!streamedDelta) {
        writeStdout(ev.text);
      } else {
        writeStdoutRaw('\n');
        streamedDelta = false;
      }
    } else if (ev.type === 'tool_start') {
      if (streamedDelta) {
        writeStdoutRaw('\n');
        streamedDelta = false;
      }
      writeStderr(`[tool:start] ${ev.name} (${ev.toolUseId})`);
    } else if (ev.type === 'tool_result') {
      writeStderr(`[tool:result] ${ev.toolUseId}`);
    } else if (ev.type === 'question_requested') {
      writeStderr(`[question] requestId=${ev.requestId} (${ev.questions.length} questions)`);
    } else if (ev.type === 'run_warning') {
      writeStderr(`[warning] ${ev.message}`);
    } else if (ev.type === 'run_finished') {
      if (streamedDelta) {
        writeStdoutRaw('\n');
        streamedDelta = false;
      }
      const meta = [
        `status=${ev.status}`,
        ...(ev.turns !== undefined ? [`turns=${ev.turns}`] : []),
        ...(ev.costUsd !== undefined ? [`costUsd=$${ev.costUsd.toFixed(4)}`] : []),
        ...(ev.error !== undefined ? [`error=${ev.error}`] : []),
      ].join(' ');
      writeStderr(`[done] ${meta}`);
    } else if (ev.type === 'error' || ev.type === 'run_unavailable') {
      if (streamedDelta) {
        writeStdoutRaw('\n');
        streamedDelta = false;
      }
      writeStderr(`[${ev.type}] ${ev.message}`);
      exitCode = 1;
    }
  }
  return exitCode;
}

export const RUN_COMMANDS: readonly CommandSpec[] = [
  {
    path: ['runs', 'create'],
    usage:
      'agentport runs create <agentId> <message> [--conversation <id>] [--metadata k=v] [--idempotency-key <k>] [--stream]',
    summary: '发起一次专家运行（自动携带 Idempotency-Key）',
    options: {
      conversation: { type: 'string' },
      metadata: { type: 'string', multiple: true },
      'idempotency-key': { type: 'string' },
      stream: { type: 'boolean' },
    },
    async run({ values, positionals, json }) {
      const [agentId, ...msgParts] = positionals;
      const message = msgParts.join(' ');
      if (!agentId || !message) {
        throw new Error('用法: agentport runs create <agentId> <message> [options]');
      }
      const client = await createClientFromContext(values);
      const metadata = parseMetadataEntries(stringArrayOpt(values, 'metadata'));
      const conversationId = stringOpt(values, 'conversation');
      const idempotencyKey = stringOpt(values, 'idempotency-key');
      const stream = boolOpt(values, 'stream');

      const res = await client.runs.create(
        {
          agentId,
          message,
          ...(conversationId !== undefined ? { conversationId } : {}),
          ...(metadata !== undefined ? { metadata } : {}),
        },
        { idempotencyKey },
      );

      if (!stream) {
        if (json) {
          printJson({
            ...res.data,
            requestId: res.requestId,
            idempotencyKey: res.idempotencyKey,
            replayed: res.replayed,
          });
        } else {
          printKeyValues([
            ['runId', res.data.runId],
            ['conversationId', res.data.conversationId],
            ['status', res.data.status],
            ['idempotencyKey', res.idempotencyKey],
            ['replayed', String(res.replayed)],
            ['requestId', res.requestId ?? '-'],
          ]);
        }
        return 0;
      }

      if (json) {
        printNdjson({
          type: 'accepted',
          ...res.data,
          requestId: res.requestId,
          idempotencyKey: res.idempotencyKey,
          replayed: res.replayed,
        });
      } else {
        writeStderr(
          `Run ${res.data.runId} (${res.data.status}) [conversation=${res.data.conversationId}, replayed=${res.replayed}]`,
        );
      }

      const { signal, dispose } = createSignalController();
      try {
        return await streamRunToOutput(client.runs.streamEvents(res.data.runId, { signal }), json);
      } finally {
        dispose();
      }
    },
  },
  {
    path: ['runs', 'list'],
    usage: 'agentport runs list [--agent <id>] [--conversation <id>] [--status <s>] [--limit <n>] [--cursor <c>]',
    summary: '分页列出运行记录',
    options: {
      agent: { type: 'string' },
      conversation: { type: 'string' },
      status: { type: 'string' },
      limit: { type: 'string' },
      cursor: { type: 'string' },
    },
    async run({ values, json }) {
      const rawStatus = stringOpt(values, 'status');
      let status: ReturnType<typeof runStatusSchema.parse> | undefined;
      if (rawStatus !== undefined) {
        const parsed = runStatusSchema.safeParse(rawStatus);
        if (!parsed.success) {
          throw new Error(`无效的 --status "${rawStatus}"，可选: ${runStatusSchema.options.join(', ')}`);
        }
        status = parsed.data;
      }
      const client = await createClientFromContext(values);
      const page = await client.runs.list({
        agentId: stringOpt(values, 'agent'),
        conversationId: stringOpt(values, 'conversation'),
        status,
        limit: parsePositiveIntOpt(stringOpt(values, 'limit'), '--limit'),
        cursor: stringOpt(values, 'cursor'),
      });
      if (json) {
        printJson(page);
      } else {
        printTable(
          ['ID', 'AGENT', 'STATUS', 'TURNS', 'COST_USD', 'CREATED'],
          page.items.map((r) => [
            r.id,
            r.agentId,
            r.status,
            r.turns === null ? '-' : String(r.turns),
            r.costUsd === null ? '-' : `$${r.costUsd.toFixed(4)}`,
            r.createdAt,
          ]),
        );
        if (page.nextCursor) writeStderr(`nextCursor: ${page.nextCursor}`);
      }
      return 0;
    },
  },
  {
    path: ['runs', 'get'],
    usage: 'agentport runs get <runId> [--expand messages,outputs]',
    summary: '查询单次运行详情（可选展开消息与产出清单）',
    options: { expand: { type: 'string' } },
    async run({ values, positionals, json }) {
      const runId = positionals[0]?.trim();
      if (!runId) throw new Error('用法: agentport runs get <runId> [--expand messages,outputs]');
      const expand = parseExpandOpt(stringOpt(values, 'expand'));
      const client = await createClientFromContext(values);
      const run = await client.runs.get(runId, { expand });
      if (json) {
        printJson(run);
      } else {
        printKeyValues([
          ['id', run.id],
          ['agentId', run.agentId],
          ['conversationId', run.conversationId],
          ['status', run.status],
          ['trigger', run.trigger],
          ['turns', run.turns === null ? '-' : String(run.turns)],
          ['costUsd', run.costUsd === null ? '-' : `$${run.costUsd.toFixed(4)}`],
          ['createdAt', run.createdAt],
          ['endedAt', run.endedAt ?? '-'],
          ...(run.error !== null ? ([['error', run.error]] as const) : []),
        ]);
        if (run.outputText) {
          writeStdout('\n--- outputText ---');
          writeStdout(run.outputText);
        }
        if (run.outputs) {
          writeStdout('\n--- outputs ---');
          printTable(
            ['PATH', 'MEDIA_TYPE', 'SIZE', 'SHA256'],
            run.outputs.map((o) => [o.path, o.mediaType, String(o.size), o.sha256]),
          );
        }
        if (run.messages) {
          writeStdout('\n--- messages ---');
          printTable(
            ['ID', 'ROLE', 'CREATED', 'TEXT'],
            run.messages.map((m) => [m.id, m.role, m.createdAt, (m.text ?? '').replace(/\s+/g, ' ').slice(0, 80)]),
          );
        }
      }
      return 0;
    },
  },
  {
    path: ['runs', 'cancel'],
    usage: 'agentport runs cancel <runId>',
    summary: '取消正在排队或运行中的运行',
    options: {},
    async run({ values, positionals, json }) {
      const runId = positionals[0]?.trim();
      if (!runId) throw new Error('用法: agentport runs cancel <runId>');
      const client = await createClientFromContext(values);
      const res = await client.runs.cancel(runId);
      if (json) {
        printJson(res);
      } else {
        printKeyValues([
          ['id', res.id],
          ['status', res.status],
          ['cancelled', String(res.cancelled)],
        ]);
      }
      return 0;
    },
  },
  {
    path: ['runs', 'instruct'],
    usage: 'agentport runs instruct <runId> <message>',
    summary: '向进行中的运行追加指令',
    options: {},
    async run({ values, positionals, json }) {
      const [runId, ...msgParts] = positionals;
      const message = msgParts.join(' ');
      if (!runId || !message) throw new Error('用法: agentport runs instruct <runId> <message>');
      const client = await createClientFromContext(values);
      const res = await client.runs.addInstruction(runId, message);
      if (json) {
        printJson(res);
      } else {
        printKeyValues([
          ['id', res.id],
          ['runId', res.runId],
          ['createdAt', res.createdAt],
        ]);
      }
      return 0;
    },
  },
  {
    path: ['runs', 'logs'],
    usage: 'agentport runs logs <runId> [--last-event-id <id>]',
    summary: '实时订阅并流式输出运行 SSE 事件（支持断线 Last-Event-ID 续传）',
    options: { 'last-event-id': { type: 'string' } },
    async run({ values, positionals, json }) {
      const runId = positionals[0]?.trim();
      if (!runId) throw new Error('用法: agentport runs logs <runId> [--last-event-id <id>]');
      const client = await createClientFromContext(values);
      const lastEventId = stringOpt(values, 'last-event-id');
      const { signal, dispose } = createSignalController();
      try {
        return await streamRunToOutput(client.runs.streamEvents(runId, { lastEventId, signal }), json);
      } finally {
        dispose();
      }
    },
  },
];
