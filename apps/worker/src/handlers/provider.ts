import { ApplicationError, type DemoProvider } from '@relay/application';
import { isJson, isJsonObject, type JsonObject } from '@relay/domain';
import { TaskError, type HandlerRegistration, type JsonRecord } from '@relay/task-sdk';
import { demo } from './demo.ts';

function requestOf(input: JsonRecord): JsonObject {
  if (isJson(input) && isJsonObject(input)) return input;
  throw new TaskError('VALIDATION', 'The input is not a JSON object');
}

/**
 * Says only what is known. None of these errors claims that the effect did not happen, so a
 * charge is never repeated after one of them.
 */
async function asked<T>(answer: Promise<T>): Promise<T> {
  try {
    return await answer;
  } catch (error) {
    if (!(error instanceof ApplicationError)) throw error;
    if (error.code === 'IDEMPOTENCY_MISMATCH') {
      throw new TaskError('PERMANENT', 'The provider knows this key from another request', {
        cause: error,
      });
    }
    throw new TaskError('TRANSIENT', 'The provider did not answer', { cause: error });
  }
}

/** Version 2 of the handlers with an effect. Version 1 only pretends to have one. */
export const providerHandlers = (provider: DemoProvider): readonly HandlerRegistration[] => [
  {
    type: 'demo.notify',
    version: 2,
    handle: demo(async (input, { idempotencyKey }) => {
      const answer = await asked(provider.notify(idempotencyKey, requestOf(input)));
      return { receipt: answer.receipt, deduplicated: answer.duplicate };
    }),
  },
  {
    type: 'demo.charge',
    version: 2,
    handle: demo(async (input, { idempotencyKey }) => {
      const { receipt } = await asked(provider.charge(idempotencyKey, requestOf(input)));
      return { receipt };
    }),
  },
];
