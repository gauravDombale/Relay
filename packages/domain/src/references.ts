import type { PathSegment, Reference, ReferenceContext } from './definition.ts';
import { isJsonObject, ownValue, type JsonObject, type JsonValue } from './json.ts';
import { limits } from './limits.ts';

const blockedSegments = new Set(['__proto__', 'prototype', 'constructor']);

function isSegment(value: JsonValue): value is PathSegment {
  if (typeof value === 'number') return Number.isInteger(value) && value >= 0 && value <= 100_000;
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 200 &&
    !blockedSegments.has(value)
  );
}

export function isReferenceWrapper(value: JsonValue): value is JsonObject {
  return isJsonObject(value) && Object.hasOwn(value, '$ref');
}

/** Reads `{"$ref": ...}`. Returns undefined unless it has exactly the documented shape. */
export function parseReference(wrapper: JsonObject): Reference | undefined {
  const reference = ownValue(wrapper, '$ref');
  if (Object.keys(wrapper).length !== 1 || !isJsonObject(reference)) return undefined;
  const path = ownValue(reference, 'path');
  if (!Array.isArray(path) || path.length > limits.referenceSegments) return undefined;
  const segments: PathSegment[] = path.filter((segment: JsonValue) => isSegment(segment));
  if (segments.length !== path.length) return undefined;
  const from = ownValue(reference, 'from');
  const node = ownValue(reference, 'node');
  const size = Object.keys(reference).length;
  if (from === 'run' && size === 2) return { from, path: segments };
  if (from === 'node' && size === 3 && typeof node === 'string')
    return { from, node, path: segments };
  return undefined;
}

export function containsReference(value: JsonValue): boolean {
  if (Array.isArray(value)) return value.some((item: JsonValue) => containsReference(item));
  if (!isJsonObject(value)) return false;
  return Object.hasOwn(value, '$ref') || Object.values(value).some(containsReference);
}

function follow(start: JsonValue, path: readonly PathSegment[]): JsonValue | undefined {
  let current: JsonValue | undefined = start;
  for (const segment of path) {
    if (Array.isArray(current)) {
      const items: readonly JsonValue[] = current;
      current = typeof segment === 'number' ? items[segment] : undefined;
    } else if (isJsonObject(current) && typeof segment === 'string') {
      current = ownValue(current, segment);
    } else {
      return undefined;
    }
  }
  return current;
}

export type ResolvedInput =
  | { readonly ok: true; readonly input: JsonObject }
  | { readonly ok: false; readonly code: 'INPUT_REF_MISSING'; readonly field: string };

/** Replaces references with values from the run input and prerequisite outputs. */
export function resolveInput(mapping: JsonObject, context: ReferenceContext): ResolvedInput {
  const entries: [string, JsonValue][] = [];
  for (const [field, value] of Object.entries(mapping)) {
    let resolved: JsonValue | undefined = value;
    if (isReferenceWrapper(value)) {
      const reference = parseReference(value);
      const source =
        reference?.from === 'node' ? context.outputs.get(reference.node) : context.runInput;
      resolved =
        reference === undefined || source === undefined
          ? undefined
          : follow(source, reference.path);
    }
    if (resolved === undefined) return { ok: false, code: 'INPUT_REF_MISSING', field };
    entries.push([field, resolved]);
  }
  return { ok: true, input: Object.fromEntries(entries) };
}
