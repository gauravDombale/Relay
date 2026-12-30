import { randomUUID } from 'node:crypto';
import {
  pino,
  stdTimeFunctions,
  type Bindings,
  type ChildLoggerOptions,
  type DestinationStream,
  type Logger,
} from 'pino';
import { redactRecord, redactText } from './redact.ts';

export type { Logger } from 'pino';

export interface LoggerOptions {
  readonly service: string;
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly version?: string;
  readonly instanceId?: string;
  readonly destination?: DestinationStream;
}

/** Pino applies `formatters.bindings` only to the root logger, so children need this. */
function redactChildBindings(logger: Logger): Logger {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the right `this` below
  const createChild = logger.child;
  // Children inherit from their parent, so this also covers grandchildren.
  Object.defineProperty(logger, 'child', {
    value(this: Logger, bindings: Bindings, options?: ChildLoggerOptions): unknown {
      return Reflect.apply(createChild, this, [redactRecord(bindings), options]);
    },
  });
  return logger;
}

/** JSON logger that redacts fields, child bindings, messages and errors before writing. */
export function createLogger(options: LoggerOptions): Logger {
  const logger = pino(
    {
      level: options.level,
      base: {
        service: options.service,
        ...(options.version !== undefined && { version: options.version }),
        instanceId: options.instanceId ?? randomUUID(),
      },
      timestamp: stdTimeFunctions.isoTime,
      formatters: {
        level: (label) => ({ level: label }),
        log: (fields) => redactRecord(fields),
      },
      // Errors are already described by redactRecord; the default would rebuild them.
      serializers: { err: (value: unknown) => value },
      hooks: { streamWrite: redactText },
    },
    options.destination ?? pino.destination({ fd: 1, sync: true }),
  );
  return redactChildBindings(logger);
}
