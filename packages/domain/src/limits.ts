/** Initial product limits from docs/product.md. */
export const limits = {
  nodes: 100,
  edges: 500,
  depth: 50,
  definitionBytes: 1_048_576,
  taskPayloadBytes: 262_144,
  attempts: 5,
  attemptMs: { min: 100, max: 900_000 },
  retryDelayMs: { min: 0, max: 3_600_000 },
  runMs: { min: 1_000, max: 604_800_000, default: 86_400_000 },
  referenceSegments: 10,
} as const;
