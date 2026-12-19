import { dirname, resolve } from 'node:path';

const ROOT = resolve(dirname(Bun.fileURLToPath(import.meta.url)), '..');

let clean = false;
for (const arg of process.argv.slice(2)) {
  if (arg === '--clean') {
    clean = true;
  } else if (arg === '-h' || arg === '--help') {
    console.log('用法: bun run down [--clean]');
    process.exit(0);
  } else {
    console.error(`未知参数: ${arg}`);
    process.exit(2);
  }
}

if (!Bun.which('docker')) {
  console.error('未找到 docker');
  process.exit(127);
}

console.log(clean ? '==> docker compose down -v（删除数据卷）' : '==> docker compose down（保留数据卷）');
const res = Bun.spawnSync(['docker', 'compose', 'down', ...(clean ? ['-v'] : [])], {
  cwd: ROOT,
  stdin: 'inherit',
  stdout: 'inherit',
  stderr: 'inherit',
});
process.exit(res.exitCode ?? 1);
