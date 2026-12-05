import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })[Symbol.asyncIterator]();
const task = JSON.parse((await lines.next()).value);
const write = (e) => new Promise((r) => process.stdout.write(`${JSON.stringify(e)}\n`, r));
const hang = task.prompt.includes('hang');
let lateTimer;
if (hang) {
  process.on('SIGTERM', () => {
    clearTimeout(lateTimer);
    const frame = { type: 'run_finished', status: 'cancelled', sessionId: `session-${task.prompt}` };
    process.stdout.write(`${JSON.stringify(frame)}\n`, () => process.exit(0));
  });
}
await write({ type: 'text_delta', text: `run:${task.prompt}:${process.env.RUN_MARKER ?? ''}` });
if (task.prompt.includes('bloat')) await write({ type: 'assistant_text', text: '"'.repeat(9 * 1024 * 1024) });
if (hang) {
  lateTimer = setTimeout(() => process.stdout.write(`${JSON.stringify({ type: 'text_delta', text: 'late' })}\n`), 400);
  for await (const line of lines) await write({ type: 'text_delta', text: `input:${line}` });
  process.exit(0);
}
if (task.prompt.includes('linger')) spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
else if (task.prompt.includes('stubborn')) {
  const c = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], {
    stdio: 'ignore',
  });
  process.stderr.write(`grandchild-pid:${c.pid}\n`);
  await new Promise((r) => setTimeout(r, 300));
}
await write({ type: 'run_finished', status: 'succeeded', sessionId: `session-${task.prompt}` });
process.exit(0);
