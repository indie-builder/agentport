import { RUNTIME_ENVIRONMENT_BUILD_LOG_LIMIT } from '@agentport/shared';
import {
  type DockerProcessResult,
  runDockerProcess,
  type SpawnFn,
  spawnDocker,
} from '../sandbox/docker-cli.js';

export { type SpawnFn, spawnDocker };

export function keepTail(text: string): string {
  return text.length > RUNTIME_ENVIRONMENT_BUILD_LOG_LIMIT
    ? text.slice(text.length - RUNTIME_ENVIRONMENT_BUILD_LOG_LIMIT)
    : text;
}

export function lastLine(text: string, maxLen?: number): string {
  const line =
    text
      .split('\n')
      .map((value) => value.trim())
      .filter((value) => value !== '')
      .at(-1) ?? '';
  return maxLen !== undefined && line.length > maxLen ? `…${line.slice(-maxLen)}` : line;
}

export function detail(stderr: string, maxLen?: number): string {
  const line = lastLine(stderr, maxLen);
  return line === '' ? '' : `: ${line}`;
}

export function runDocker(
  spawnFn: SpawnFn,
  args: string[],
  signal: AbortSignal | undefined,
  onOutput?: (chunk: string) => void,
): Promise<DockerProcessResult> {
  return runDockerProcess({
    args,
    spawn: spawnFn,
    tailLimit: RUNTIME_ENVIRONMENT_BUILD_LOG_LIMIT,
    signal,
    onOutput,
  });
}
