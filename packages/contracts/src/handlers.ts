/**
 * Every task type that a workflow may use. The API validates definitions against this list
 * without loading any handler code. A released version never changes: add a new one instead.
 */
const demoConfig = {
  type: 'object',
  additionalProperties: false,
  properties: {
    durationMs: { type: 'integer', minimum: 0, maximum: 60_000 },
    failFirstAttempts: { type: 'integer', minimum: 0, maximum: 5 },
  },
} as const;

export const handlerDescriptors = [
  { type: 'demo.fetch', version: 1, effectClass: 'PURE', configSchema: demoConfig },
  { type: 'demo.extract', version: 1, effectClass: 'PURE', configSchema: demoConfig },
  { type: 'demo.classify', version: 1, effectClass: 'PURE', configSchema: demoConfig },
  { type: 'demo.notify', version: 1, effectClass: 'IDEMPOTENT', configSchema: demoConfig },
  { type: 'demo.charge', version: 1, effectClass: 'NON_IDEMPOTENT', configSchema: demoConfig },
  // These have a real, lasting effect at the demo provider.
  { type: 'demo.notify', version: 2, effectClass: 'IDEMPOTENT', configSchema: demoConfig },
  { type: 'demo.charge', version: 2, effectClass: 'NON_IDEMPOTENT', configSchema: demoConfig },
] as const;
