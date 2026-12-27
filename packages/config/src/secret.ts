import { inspect } from 'node:util';

const REDACTED = '[REDACTED]';

/** Holds a sensitive value so that logging, printing or serializing it is harmless. */
export class Secret {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  /** The only way to read the value. Call it at the point of use. */
  reveal(): string {
    return this.#value;
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  [inspect.custom](): string {
    return REDACTED;
  }
}
