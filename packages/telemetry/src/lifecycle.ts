import type { Logger } from './logger.ts';

export interface RunningService {
  /** Stops accepting work, finishes what is in progress and releases resources. */
  stop(): Promise<void>;
}

export interface RunOptions {
  readonly logger: Logger;
  readonly shutdownTimeoutMs: number;
  readonly start: () => Promise<RunningService>;
}

async function stopWithin(service: RunningService, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<false>((resolve) => {
    timer = setTimeout(() => {
      resolve(false);
    }, timeoutMs);
  });
  try {
    return await Promise.race([service.stop().then(() => true), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Runs a service until a signal or fatal error, then stops it within the deadline. */
export async function runService({ logger, shutdownTimeoutMs, start }: RunOptions): Promise<void> {
  let service: RunningService | undefined;
  let stopping = false;

  const shutdown = async (reason: string, exitCode: number): Promise<void> => {
    if (stopping) return;
    stopping = true;
    logger.info({ reason }, 'shutdown started');
    let code = exitCode;
    try {
      if (service !== undefined && !(await stopWithin(service, shutdownTimeoutMs))) {
        logger.error({ shutdownTimeoutMs }, 'shutdown deadline exceeded');
        code = 1;
      }
    } catch (error) {
      logger.error({ err: error }, 'shutdown failed');
      code = 1;
    }
    logger.info({ exitCode: code }, 'shutdown finished');
    process.exit(code);
  };

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => void shutdown(signal, 0));
  }
  process.on('uncaughtException', (error) => {
    logger.fatal({ err: error }, 'uncaught exception');
    void shutdown('uncaughtException', 1);
  });
  process.on('unhandledRejection', (error) => {
    logger.fatal({ err: error }, 'unhandled rejection');
    void shutdown('unhandledRejection', 1);
  });

  try {
    service = await start();
    logger.info('service started');
  } catch (error) {
    logger.fatal({ err: error }, 'service failed to start');
    await shutdown('startFailed', 1);
  }
}
