export type JsonValue = null | boolean | number | string | readonly JsonValue[] | JsonObject;
export interface JsonObject {
  readonly [key: string]: JsonValue;
}

const MAX_DEPTH = 32;

/** Explains why a value is not JSON that PostgreSQL can store unchanged, if it is not. */
export function findJsonProblem(value: unknown, depth = 0): string | undefined {
  if (depth > MAX_DEPTH) return `is nested more than ${MAX_DEPTH} levels deep`;
  switch (typeof value) {
    case 'boolean':
      return undefined;
    case 'number':
      return Number.isFinite(value) ? undefined : 'contains a number that is not finite';
    case 'string':
      return findTextProblem(value);
    case 'object': {
      if (value === null) return undefined;
      const children: unknown[] = Array.isArray(value) ? value : Object.values(value);
      const keys = Array.isArray(value) ? [] : Object.keys(value);
      for (const key of keys) {
        if (key === '__proto__') return 'contains the reserved key __proto__';
        const problem = findTextProblem(key);
        if (problem !== undefined) return problem;
      }
      for (const child of children) {
        const problem = findJsonProblem(child, depth + 1);
        if (problem !== undefined) return problem;
      }
      return undefined;
    }
    default:
      return 'contains a value that is not JSON';
  }
}

function findTextProblem(text: string): string | undefined {
  if (text.includes('\0')) return 'contains a null character';
  return text.isWellFormed() ? undefined : 'contains invalid Unicode';
}

export function isJson(value: unknown): value is JsonValue {
  return findJsonProblem(value) === undefined;
}

export function isJsonArray(value: JsonValue | undefined): value is readonly JsonValue[] {
  return Array.isArray(value);
}

export function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Own properties only, so names such as `constructor` never reach the prototype. */
export function ownValue(object: JsonObject, key: string): JsonValue | undefined {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}
