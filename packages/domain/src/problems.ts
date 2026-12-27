export type ProblemCode =
  | 'INVALID_DEFINITION'
  | 'INVALID_SCHEMA'
  | 'INVALID_VALUE'
  | 'INVALID_CONFIG'
  | 'LIMIT_EXCEEDED'
  | 'DUPLICATE_NODE'
  | 'UNKNOWN_HANDLER'
  | 'UNKNOWN_DEPENDENCY'
  | 'DUPLICATE_DEPENDENCY'
  | 'GRAPH_CYCLE'
  | 'INVALID_REFERENCE'
  | 'ACKNOWLEDGEMENT_REQUIRED';

export interface Problem {
  readonly code: ProblemCode;
  /** Location in the checked document, for example `nodes[2].timeoutMs`. */
  readonly path: string;
  readonly message: string;
}

const MAX_PROBLEMS = 50;
const MAX_TEXT = 300;

const shorten = (text: string): string =>
  text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}...` : text;

/** Bounds the number and size of problems, so hostile input cannot produce a huge response. */
export class ProblemList {
  readonly #problems: Problem[] = [];

  add(code: ProblemCode, path: string, message: string): void {
    if (this.#problems.length >= MAX_PROBLEMS) return;
    this.#problems.push({ code, path: shorten(path), message: shorten(message) });
  }

  isEmpty(): boolean {
    return this.#problems.length === 0;
  }

  toArray(): readonly Problem[] {
    return [...this.#problems];
  }
}

export type Result<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly problems: readonly Problem[] };
