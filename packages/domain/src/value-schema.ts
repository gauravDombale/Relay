import { isJsonObject, ownValue, type JsonValue } from './json.ts';
import type { ProblemList } from './problems.ts';

/**
 * A small subset of JSON Schema (ADR 0009). Authors supply these schemas, so there are no
 * regular expressions, references or generated code that could be abused.
 */
export interface ValueSchema {
  readonly type: SchemaType;
  readonly title?: string;
  readonly description?: string;
  readonly enum?: readonly (string | number)[];
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly items?: ValueSchema;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly properties?: Readonly<Record<string, ValueSchema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
}

const keywords = {
  string: ['enum', 'minLength', 'maxLength'],
  number: ['enum', 'minimum', 'maximum'],
  integer: ['enum', 'minimum', 'maximum'],
  boolean: [],
  null: [],
  array: ['items', 'minItems', 'maxItems'],
  object: ['properties', 'required', 'additionalProperties'],
} as const satisfies Record<string, readonly (keyof ValueSchema)[]>;

export type SchemaType = keyof typeof keywords;

const MAX_SCHEMA_DEPTH = 10;
const MAX_ENUM = 200;

function isSchemaType(value: JsonValue | undefined): value is SchemaType {
  return typeof value === 'string' && Object.hasOwn(keywords, value);
}

const isCount = (value: JsonValue): boolean => Number.isSafeInteger(value) && Number(value) >= 0;

function isKeywordValueValid(type: SchemaType, keyword: string, value: JsonValue): boolean {
  switch (keyword) {
    case 'title':
    case 'description':
      return typeof value === 'string' && value.length <= 1_000;
    case 'enum': {
      const expected = type === 'string' ? 'string' : 'number';
      return (
        Array.isArray(value) &&
        value.length > 0 &&
        value.length <= MAX_ENUM &&
        value.every((item) => typeof item === expected)
      );
    }
    case 'minimum':
    case 'maximum':
      return typeof value === 'number';
    case 'minLength':
    case 'maxLength':
    case 'minItems':
    case 'maxItems':
      return isCount(value);
    case 'required':
      return Array.isArray(value) && value.every((item) => typeof item === 'string');
    case 'additionalProperties':
      return typeof value === 'boolean';
    default:
      return true; // `items` and `properties` are checked by recursion.
  }
}

/** Reports every problem in a schema. The value is a usable schema only if none are added. */
export function checkSchema(
  schema: JsonValue | undefined,
  path: string,
  problems: ProblemList,
  depth = 0,
): schema is JsonValue & ValueSchema {
  const fail = (at: string, message: string): false => {
    problems.add('INVALID_SCHEMA', at, message);
    return false;
  };
  if (depth > MAX_SCHEMA_DEPTH) {
    return fail(path, `Schemas may be at most ${MAX_SCHEMA_DEPTH} levels deep`);
  }
  if (!isJsonObject(schema)) return fail(path, 'A schema must be an object');
  const type = ownValue(schema, 'type');
  if (!isSchemaType(type)) {
    return fail(`${path}.type`, `type must be one of ${Object.keys(keywords).join(', ')}`);
  }
  let valid = true;
  const allowed: readonly string[] = ['type', 'title', 'description', ...keywords[type]];
  for (const [keyword, value] of Object.entries(schema)) {
    if (!allowed.includes(keyword)) {
      valid = fail(`${path}.${keyword}`, `${keyword} is not supported for type ${type}`);
    } else if (keyword !== 'type' && !isKeywordValueValid(type, keyword, value)) {
      valid = fail(`${path}.${keyword}`, `${keyword} has an invalid value`);
    }
  }
  const items = ownValue(schema, 'items');
  if (type === 'array' && items !== undefined) {
    valid = checkSchema(items, `${path}.items`, problems, depth + 1) && valid;
  }
  const properties = ownValue(schema, 'properties');
  if (type === 'object' && properties !== undefined) {
    if (!isJsonObject(properties))
      return fail(`${path}.properties`, 'properties must be an object');
    for (const [name, property] of Object.entries(properties)) {
      valid = checkSchema(property, `${path}.properties.${name}`, problems, depth + 1) && valid;
    }
  }
  return valid;
}

function matchesType(type: SchemaType, value: JsonValue): boolean {
  switch (type) {
    case 'null':
      return value === null;
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isJsonObject(value);
    case 'integer':
      return Number.isInteger(value);
    case 'string':
    case 'number':
    case 'boolean':
      return typeof value === type;
  }
}

/** Reports every way in which a value does not match a schema that passed `checkSchema`. */
export function checkValue(
  schema: ValueSchema,
  value: JsonValue,
  path: string,
  problems: ProblemList,
): void {
  const fail = (message: string, at = path): void => {
    problems.add('INVALID_VALUE', at, message);
  };
  const range = (size: number, min: number | undefined, max: number | undefined, unit: string) => {
    if (min !== undefined && size < min) fail(`must have at least ${min} ${unit}`);
    if (max !== undefined && size > max) fail(`must have at most ${max} ${unit}`);
  };
  if (!matchesType(schema.type, value)) {
    fail(`must be of type ${schema.type}`);
    return;
  }
  if (typeof value === 'string' || typeof value === 'number') {
    if (schema.enum !== undefined && !schema.enum.includes(value)) {
      fail('must be one of the allowed values');
    }
  }
  if (typeof value === 'string') {
    range(value.length, schema.minLength, schema.maxLength, 'characters');
  } else if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) fail(`must be ≥ ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) fail(`must be ≤ ${schema.maximum}`);
  } else if (Array.isArray(value)) {
    range(value.length, schema.minItems, schema.maxItems, 'items');
    const { items } = schema;
    if (items !== undefined) {
      value.forEach((item: JsonValue, index) => {
        checkValue(items, item, `${path}[${index}]`, problems);
      });
    }
  } else if (isJsonObject(value)) {
    const properties = schema.properties ?? {};
    for (const name of schema.required ?? []) {
      if (!Object.hasOwn(value, name)) fail('is required', `${path}.${name}`);
    }
    for (const [name, child] of Object.entries(value)) {
      const property = Object.hasOwn(properties, name) ? properties[name] : undefined;
      if (property !== undefined) checkValue(property, child, `${path}.${name}`, problems);
      else if (schema.additionalProperties === false) fail('is not allowed', `${path}.${name}`);
    }
  }
}
