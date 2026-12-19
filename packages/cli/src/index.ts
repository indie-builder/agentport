#!/usr/bin/env bun
import { runCli } from './commands.js';

export { runCli } from './commands.js';
export * from './config.js';

if (import.meta.main) {
  process.exit(await runCli(process.argv.slice(2)));
}
