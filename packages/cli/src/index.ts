#!/usr/bin/env bun
import { runCli } from './commands.js';

export { runCli } from './commands.js';
export {
  type CliConfig,
  DEFAULT_PROFILE,
  maskToken,
  normalizeServerUrl,
  type ProfileConfig,
  readCliConfig,
  resolveAuth,
  resolveConfigPath,
  type ResolvedAuth,
  writeCliConfig,
} from './config.js';

if (import.meta.main) {
  const exitCode = await runCli(process.argv.slice(2));
  process.exit(exitCode);
}
