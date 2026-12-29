import type { JsonObject, JsonValue } from './json.ts';
import type { ValueSchema } from './value-schema.ts';

/** What may happen outside Relay if a task runs more than once (ADR 0003). */
export type EffectClass = 'PURE' | 'IDEMPOTENT' | 'NON_IDEMPOTENT';

export interface HandlerInfo {
  readonly effectClass: EffectClass;
  readonly configSchema: ValueSchema;
}

export interface HandlerCatalog {
  find(type: string, version: number): HandlerInfo | undefined;
}

export type PathSegment = string | number;

export type Reference =
  | { readonly from: 'run'; readonly path: readonly PathSegment[] }
  | { readonly from: 'node'; readonly node: string; readonly path: readonly PathSegment[] };

export interface RetryPolicy {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
}

export interface NodeDefinition {
  readonly id: string;
  readonly type: string;
  readonly handlerVersion: number;
  readonly dependsOn: readonly string[];
  readonly config: JsonObject;
  /** Each value is a literal, or `{"$ref": Reference}`. */
  readonly input: JsonObject;
  readonly timeoutMs: number;
  readonly retry: RetryPolicy;
}

export interface CompiledNode extends NodeDefinition {
  readonly effectClass: EffectClass;
}

/** A validated definition with every default filled in. This is what gets published. */
export interface CompiledWorkflow {
  readonly schemaVersion: 1;
  readonly inputSchema: ValueSchema;
  readonly runTimeoutMs: number;
  /** Tasks of one run that may run at the same time. Absent if only the tenant's limits apply. */
  readonly maxActiveTasks?: number;
  readonly nodes: readonly CompiledNode[];
}

export interface ReferenceContext {
  readonly runInput: JsonValue;
  readonly outputs: ReadonlyMap<string, JsonValue>;
}
