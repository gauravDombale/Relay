import { handlerDescriptors } from '@relay/contracts';
import type { TaskHandler } from './handler.ts';

export interface HandlerRegistration {
  readonly type: string;
  readonly version: number;
  readonly handle: TaskHandler;
}

export interface HandlerRegistry {
  /** What this worker can run. It claims nothing else. */
  readonly supported: readonly { readonly type: string; readonly version: number }[];
  find(type: string, version: number): TaskHandler | undefined;
}

const keyOf = (type: string, version: number): string => `${type}@${version}`;

/**
 * The fixed list of reviewed handlers in this build. Refuses a handler that is not described
 * in `@relay/contracts`, because workflows could never have been checked against it.
 */
export function createRegistry(registrations: readonly HandlerRegistration[]): HandlerRegistry {
  const handlers = new Map<string, TaskHandler>();
  for (const { type, version, handle } of registrations) {
    const key = keyOf(type, version);
    if (!handlerDescriptors.some((known) => known.type === type && known.version === version)) {
      throw new Error(`Handler ${key} is not described in @relay/contracts`);
    }
    if (handlers.has(key)) throw new Error(`Handler ${key} is registered twice`);
    handlers.set(key, handle);
  }
  return {
    supported: registrations.map(({ type, version }) => ({ type, version })),
    find: (type, version) => handlers.get(keyOf(type, version)),
  };
}
