export type JsonObject = Readonly<Record<string, unknown>>;

export const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The order of an object's fields has no meaning, and the database does not keep it. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => sameJson(item, b[index]));
  }
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((key) => Object.hasOwn(b, key) && sameJson(a[key], b[key]))
    );
  }
  return false;
}

/** A copy with one field changed. Undefined removes the field. Every other field stays. */
export function withField(source: JsonObject, name: string, value: unknown): JsonObject {
  const fields = Object.entries(source).filter(([key]) => value !== undefined || key !== name);
  // Built from entries, so that a field called __proto__ is only a field.
  const copy = Object.fromEntries(fields);
  if (value !== undefined) {
    Object.defineProperty(copy, name, {
      value,
      configurable: true,
      enumerable: true,
      writable: true,
    });
  }
  return copy;
}

export const writeJson = (value: unknown): string => JSON.stringify(value, null, 2);

export type ReadJson<T = unknown> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly problem: string };

export function readJson(text: string): ReadJson {
  try {
    const value: unknown = JSON.parse(text);
    return { ok: true, value };
  } catch (error) {
    return { ok: false, problem: error instanceof Error ? error.message : 'This is not JSON' };
  }
}

export function readJsonObject(text: string): ReadJson<JsonObject> {
  const read = readJson(text);
  if (!read.ok) return read;
  return isObject(read.value)
    ? { ok: true, value: read.value }
    : { ok: false, problem: 'This must be a JSON object, so it starts with {' };
}
