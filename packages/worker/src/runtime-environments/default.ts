import { type Database, repo } from '@agentport/db';
import type { Logger } from 'pino';

interface DefaultEnvironmentStore {
  getDefault: () => Promise<{ id: string } | null>;
  register: (image: { imageTag: string; imageId: string }) => Promise<unknown>;
}

interface DefaultEnvironmentDeps {
  store: DefaultEnvironmentStore;
  ensureDefaultAgentPublished: () => Promise<void>;
  ensureImage: (image: string, signal: AbortSignal) => Promise<void>;
  resolveImageId: (image: string) => Promise<string | null>;
  sandboxImage: string;
  signal: AbortSignal;
  logger: Logger;
}

const DEFAULT_ENVIRONMENT_RETRY_MS = 60_000;

async function ensureDefaultEnvironment(
  deps: DefaultEnvironmentDeps,
): Promise<'exists' | 'registered'> {
  if ((await deps.store.getDefault()) !== null) {
    await deps.ensureDefaultAgentPublished();
    return 'exists';
  }
  await deps.ensureImage(deps.sandboxImage, deps.signal);
  const imageId = await deps.resolveImageId(deps.sandboxImage);
  if (imageId === null) {
    throw new Error(`sandbox image ${deps.sandboxImage} is not present locally after pull`);
  }
  await deps.store.register({ imageTag: deps.sandboxImage, imageId });
  await deps.ensureDefaultAgentPublished();
  deps.logger.info({ image: deps.sandboxImage, imageId }, 'default runtime environment registered');
  return 'registered';
}

function startDefaultEnvironmentRetry(
  deps: DefaultEnvironmentDeps,
  retryMs: number = DEFAULT_ENVIRONMENT_RETRY_MS,
): () => Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  let inFlight: Promise<void> = Promise.resolve();
  let stopped = false;
  const attempt = (): void => {
    if (stopped || deps.signal.aborted) return;
    inFlight = ensureDefaultEnvironment(deps).then(
      () => undefined,
      (err: unknown) => {
        deps.logger.error(
          { err, image: deps.sandboxImage },
          'default runtime environment registration failed; retrying',
        );
        if (stopped || deps.signal.aborted) return;
        timer = setTimeout(attempt, retryMs);
        timer.unref();
      },
    );
  };
  timer = setTimeout(attempt, retryMs);
  timer.unref();
  return async () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    await inFlight;
  };
}

export async function initDefaultEnvironment(input: {
  db: Database;
  ensureImage: (image: string, signal: AbortSignal) => Promise<void>;
  resolveImageId: (image: string) => Promise<string | null>;
  sandboxImage: string;
  signal: AbortSignal;
  logger: Logger;
}): Promise<(() => Promise<void>) | undefined> {
  const deps: DefaultEnvironmentDeps = {
    store: {
      getDefault: () => repo.runtimeEnvironments.getDefaultRuntimeEnvironment(input.db),
      register: async (image) => {
        await repo.runtimeEnvironments.ensureDefaultRuntimeEnvironment(input.db, image);
      },
    },
    ensureDefaultAgentPublished: () => repo.agents.publishDefaultAgentIfNeeded(input.db),
    ensureImage: input.ensureImage,
    resolveImageId: input.resolveImageId,
    sandboxImage: input.sandboxImage,
    signal: input.signal,
    logger: input.logger,
  };
  try {
    await ensureDefaultEnvironment(deps);
    return undefined;
  } catch (err) {
    input.logger.error(
      { err, image: input.sandboxImage },
      'default runtime environment registration failed; sandbox creation will fail until it succeeds; retrying',
    );
    return startDefaultEnvironmentRetry(deps);
  }
}
