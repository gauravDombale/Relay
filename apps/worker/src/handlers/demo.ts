import { setTimeout as delay } from 'node:timers/promises';
import {
  TaskError,
  type HandlerRegistration,
  type JsonRecord,
  type TaskContext,
  type TaskHandler,
} from '@relay/task-sdk';

/** Deterministic handlers without external effects. The fake provider arrives in slice 4.3. */
const demo =
  (work: (input: JsonRecord, context: TaskContext) => JsonRecord): TaskHandler =>
  async (input, context) => {
    const { durationMs, failFirstAttempts } = context.config;
    if (typeof durationMs === 'number') {
      await delay(durationMs, undefined, { signal: context.signal });
    }
    if (typeof failFirstAttempts === 'number' && context.attempt <= failFirstAttempts) {
      throw new TaskError('TRANSIENT', `Injected failure of attempt ${context.attempt}`, {
        effectNotPerformed: true,
      });
    }
    return work(input, context);
  };

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const words = (value: unknown): string[] => text(value).split(/\s+/).filter(Boolean);

export const demoHandlers: readonly HandlerRegistration[] = [
  {
    type: 'demo.fetch',
    version: 1,
    handle: demo(({ url }) => ({ body: `Contents of ${text(url)}` })),
  },
  { type: 'demo.extract', version: 1, handle: demo(({ body }) => ({ words: words(body).length })) },
  {
    type: 'demo.classify',
    version: 1,
    handle: demo(({ body }) => ({ label: words(body).length > 100 ? 'long' : 'short' })),
  },
  {
    type: 'demo.notify',
    version: 1,
    handle: demo((_input, { idempotencyKey }) => ({ deliveredAs: idempotencyKey })),
  },
  {
    type: 'demo.charge',
    version: 1,
    handle: demo((_input, { idempotencyKey }) => ({ chargedAs: idempotencyKey })),
  },
];
