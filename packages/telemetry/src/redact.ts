const REDACTED = '[REDACTED]';
const MAX_DEPTH = 6;
const MAX_ITEMS = 50;
const MAX_TEXT = 4_000;

const sensitiveKey =
  /passw(?:or)?d|passphrase|secret|token|authorization|cookie|credential|api[-_]?key|private[-_]?key/i;

// Lengths are bounded so hostile input cannot make matching slow.
const urlCredentials = /([a-z][a-z0-9+.-]{0,20}:\/\/)[^\s"/@]{1,512}@/gi;
const authorizationScheme = /\b(Bearer|Basic) {1,4}[A-Za-z0-9._~+/=-]{4,4096}/gi;

export function redactText(text: string): string {
  return text
    .replace(urlCredentials, `$1${REDACTED}@`)
    .replace(authorizationScheme, `$1 ${REDACTED}`);
}

function truncate(text: string): string {
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}...[truncated]` : text;
}

function describeError(error: Error, depth: number): Record<string, unknown> {
  // Only known-safe fields. Database errors also carry `detail`, which can hold row values.
  const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined;
  return {
    type: error.name,
    message: truncate(redactText(error.message)),
    ...(code === undefined ? {} : { code }),
    ...(error.stack === undefined ? {} : { stack: truncate(redactText(error.stack)) }),
    ...(error.cause === undefined ? {} : { cause: redactValue(error.cause, depth + 1) }),
  };
}

function redactObject(value: object, depth: number): unknown {
  if (value instanceof Error) return describeError(value, depth);
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (ArrayBuffer.isView(value)) return `[binary ${value.byteLength} bytes]`;
  if (Array.isArray(value)) {
    const items: unknown[] = value.slice(0, MAX_ITEMS).map((item) => redactValue(item, depth + 1));
    if (value.length > MAX_ITEMS) items.push(`[${value.length - MAX_ITEMS} more]`);
    return items;
  }
  if ('toJSON' in value && typeof value.toJSON === 'function') {
    const json: unknown = Reflect.apply(value.toJSON, value, []);
    return typeof json === 'object' ? '[object]' : redactValue(json, depth + 1);
  }
  return redactRecord(value, depth);
}

export function redactValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return truncate(redactText(value));
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (typeof value !== 'object' || value === null) return value;
  if (depth >= MAX_DEPTH) return '[too deep]';
  return redactObject(value, depth);
}

/** Copies an object, hiding values under sensitive names and credentials inside text. */
export function redactRecord(record: object, depth = 0): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record).slice(0, MAX_ITEMS)) {
    result[key] =
      sensitiveKey.test(key) && value !== undefined ? REDACTED : redactValue(value, depth + 1);
  }
  return result;
}
