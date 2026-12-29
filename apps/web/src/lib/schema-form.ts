import { isObject, type JsonObject } from './json.ts';

/** One input of a form that is made from a value schema (ADR 0009). */
export interface FormField {
  readonly name: string;
  readonly label: string;
  readonly description: string | undefined;
  readonly required: boolean;
  /** `json` for lists and objects, which have no input of their own. */
  readonly kind: 'text' | 'number' | 'integer' | 'boolean' | 'choice' | 'json';
  readonly choices: readonly (string | number)[];
  readonly minimum: number | undefined;
  readonly maximum: number | undefined;
}

const mostFields = 50;

const numberOr = (value: unknown): number | undefined =>
  typeof value === 'number' ? value : undefined;
const isChoice = (value: unknown): value is string | number =>
  typeof value === 'string' || typeof value === 'number';
const textOr = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;

function kindOf(schema: JsonObject): FormField['kind'] {
  const { type } = schema;
  if (Array.isArray(schema['enum'])) return 'choice';
  if (type === 'string') return 'text';
  return type === 'number' || type === 'integer' || type === 'boolean' ? type : 'json';
}

/**
 * The inputs for an object, or undefined if its schema does not say which fields there are. Then
 * only JSON can show it.
 */
export function readFields(schema: unknown): readonly FormField[] | undefined {
  if (!isObject(schema) || !isObject(schema['properties'])) return undefined;
  const properties = Object.entries(schema['properties']);
  if (properties.length === 0 || properties.length > mostFields) return undefined;
  const { required } = schema;
  return properties.map(([name, property]) => {
    const field = isObject(property) ? property : {};
    const choices: unknown[] = Array.isArray(field['enum']) ? field['enum'] : [];
    return {
      name,
      label: textOr(field['title']) ?? name,
      description: textOr(field['description']),
      required: Array.isArray(required) && required.includes(name),
      kind: kindOf(field),
      choices: choices.filter(isChoice),
      minimum: numberOr(field['minimum']),
      maximum: numberOr(field['maximum']),
    };
  });
}

/** Whether a form shows this value truthfully. For example, it cannot show text as a number. */
export function fitsField(field: FormField, value: unknown): boolean {
  if (value === undefined) return true;
  switch (field.kind) {
    case 'text':
      // One line only: an input would drop the line breaks without a word.
      return typeof value === 'string' && value !== '' && !/[\r\n]/.test(value);
    case 'number':
    case 'integer':
      return typeof value === 'number';
    case 'boolean':
      return typeof value === 'boolean';
    case 'choice':
      return field.choices.some((choice) => choice === value);
    case 'json':
      return isObject(value) || Array.isArray(value);
  }
}

/** True if the form shows everything in the value, so that nothing in it is hidden. */
export const fitsForm = (fields: readonly FormField[], value: JsonObject): boolean =>
  Object.keys(value).every((name) => fields.some((field) => field.name === name)) &&
  fields.every((field) => fitsField(field, value[field.name]));
