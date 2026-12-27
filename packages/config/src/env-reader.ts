import { readFileSync } from 'node:fs';
import { Secret } from './secret.ts';

export type Env = Readonly<Record<string, string | undefined>>;

/** Lists every configuration problem by variable name. Never includes a value. */
export class ConfigError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`Invalid configuration: ${problems.join('; ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

/**
 * Reads settings and collects problems, so one start reports all of them.
 * Values returned before `finish()` succeeds must not be used.
 */
export class EnvReader {
  readonly #env: Env;
  readonly #problems: string[] = [];

  constructor(env: Env) {
    this.#env = env;
  }

  problem(message: string): void {
    this.#problems.push(message);
  }

  has(name: string): boolean {
    return this.#read(name) !== undefined;
  }

  string(name: string, fallback?: string): string {
    const value = this.#read(name) ?? fallback;
    if (value === undefined) {
      this.problem(`${name} is required`);
      return '';
    }
    return value;
  }

  integer(name: string, options: { fallback?: number; min: number; max: number }): number {
    const raw = this.#read(name);
    if (raw === undefined) {
      if (options.fallback === undefined) this.problem(`${name} is required`);
      return options.fallback ?? options.min;
    }
    const value = Number(raw);
    if (!/^\d{1,15}$/.test(raw) || value < options.min || value > options.max) {
      this.problem(`${name} must be an integer from ${options.min} to ${options.max}`);
      return options.min;
    }
    return value;
  }

  oneOf<const T extends string>(name: string, values: readonly [T, ...T[]], fallback?: T): T {
    const raw = this.#read(name) ?? fallback;
    const match = values.find((value) => value === raw);
    if (match === undefined) {
      this.problem(
        raw === undefined ? `${name} is required` : `${name} must be one of ${values.join(', ')}`,
      );
      return values[0];
    }
    return match;
  }

  /** Reads `NAME`, or the file named by `NAME_FILE` for mounted secrets. */
  secret(name: string): Secret {
    const direct = this.#read(name);
    const file = this.#read(`${name}_FILE`);
    if (direct !== undefined && file !== undefined) {
      this.problem(`set only one of ${name} and ${name}_FILE`);
      return new Secret('');
    }
    if (direct !== undefined) return new Secret(direct);
    if (file === undefined) {
      this.problem(`${name} or ${name}_FILE is required`);
      return new Secret('');
    }
    const content = this.#readFile(`${name}_FILE`, file);
    if (content === '') this.problem(`${name}_FILE points to an empty file`);
    return new Secret(content ?? '');
  }

  file(name: string): string | undefined {
    const path = this.#read(name);
    return path === undefined ? undefined : this.#readFile(name, path);
  }

  finish(): void {
    if (this.#problems.length > 0) throw new ConfigError(this.#problems);
  }

  #read(name: string): string | undefined {
    const value = this.#env[name]?.trim();
    return value === undefined || value === '' ? undefined : value;
  }

  #readFile(name: string, path: string): string | undefined {
    try {
      return readFileSync(path, 'utf8').trim();
    } catch {
      this.problem(`${name} cannot be read`);
      return undefined;
    }
  }
}
