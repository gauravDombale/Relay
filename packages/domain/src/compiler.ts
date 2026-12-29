import type {
  CompiledNode,
  CompiledWorkflow,
  HandlerCatalog,
  NodeDefinition,
  RetryPolicy,
} from './definition.ts';
import { findJsonProblem, isJson, isJsonArray, isJsonObject, ownValue } from './json.ts';
import type { JsonObject, JsonValue } from './json.ts';
import { limits } from './limits.ts';
import { ProblemList, type Result } from './problems.ts';
import { containsReference, isReferenceWrapper, parseReference } from './references.ts';
import { checkSchema, checkValue, type ValueSchema } from './value-schema.ts';

const nodeId = /^[a-z][a-z0-9_-]{0,62}$/;
const handlerType = /^[a-z][a-z0-9_.-]{0,99}$/;
const defaultRetry: RetryPolicy = { maxAttempts: 3, baseDelayMs: 1_000, maxDelayMs: 60_000 };
const defaultTimeoutMs = 60_000;

interface Parsed {
  readonly node: NodeDefinition;
  readonly path: string;
}

class Reader {
  readonly #problems: ProblemList;

  constructor(problems: ProblemList) {
    this.#problems = problems;
  }

  invalid(path: string, message: string): void {
    this.#problems.add('INVALID_DEFINITION', path, message);
  }

  object(value: JsonValue | undefined, path: string, allowed: readonly string[]): JsonObject {
    if (!isJsonObject(value)) {
      this.invalid(path, 'must be an object');
      return {};
    }
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) this.invalid(`${path}.${key}`, 'is not a known field');
    }
    return value;
  }

  integer(
    source: JsonObject,
    key: string,
    path: string,
    range: { min: number; max: number; fallback?: number },
  ): number {
    const value = ownValue(source, key) ?? range.fallback;
    if (typeof value === 'number' && Number.isInteger(value)) {
      if (value >= range.min && value <= range.max) return value;
    }
    this.invalid(`${path}.${key}`, `must be a whole number from ${range.min} to ${range.max}`);
    return range.min;
  }

  matching(source: JsonObject, key: string, path: string, pattern: RegExp): string {
    const value = ownValue(source, key);
    if (typeof value === 'string' && pattern.test(value)) return value;
    this.invalid(`${path}.${key}`, `must match ${pattern.source}`);
    return '';
  }
}

function parseRetry(value: JsonValue | undefined, path: string, read: Reader): RetryPolicy {
  if (value === undefined) return defaultRetry;
  const source = read.object(value, path, ['maxAttempts', 'baseDelayMs', 'maxDelayMs']);
  const retry = {
    maxAttempts: read.integer(source, 'maxAttempts', path, {
      min: 1,
      max: limits.attempts,
      fallback: defaultRetry.maxAttempts,
    }),
    baseDelayMs: read.integer(source, 'baseDelayMs', path, {
      ...limits.retryDelayMs,
      fallback: defaultRetry.baseDelayMs,
    }),
    maxDelayMs: read.integer(source, 'maxDelayMs', path, {
      ...limits.retryDelayMs,
      fallback: defaultRetry.maxDelayMs,
    }),
  };
  if (retry.baseDelayMs > retry.maxDelayMs) {
    read.invalid(`${path}.baseDelayMs`, 'must not exceed maxDelayMs');
  }
  return retry;
}

function parseNode(value: JsonValue, path: string, read: Reader): NodeDefinition {
  const source = read.object(value, path, [
    'id',
    'type',
    'handlerVersion',
    'dependsOn',
    'config',
    'input',
    'timeoutMs',
    'retry',
  ]);
  const dependsOn = ownValue(source, 'dependsOn') ?? [];
  const parents: string[] = isJsonArray(dependsOn)
    ? dependsOn.filter(
        (parent): parent is string => typeof parent === 'string' && nodeId.test(parent),
      )
    : [];
  if (!isJsonArray(dependsOn) || parents.length !== dependsOn.length) {
    read.invalid(`${path}.dependsOn`, 'must be a list of node IDs');
  }
  const objectField = (key: string): JsonObject => {
    const field = ownValue(source, key) ?? {};
    if (isJsonObject(field)) return field;
    read.invalid(`${path}.${key}`, 'must be an object');
    return {};
  };
  return {
    id: read.matching(source, 'id', path, nodeId),
    type: read.matching(source, 'type', path, handlerType),
    handlerVersion: read.integer(source, 'handlerVersion', path, { min: 1, max: 1_000_000 }),
    dependsOn: parents,
    config: objectField('config'),
    input: objectField('input'),
    timeoutMs: read.integer(source, 'timeoutMs', path, {
      ...limits.attemptMs,
      fallback: defaultTimeoutMs,
    }),
    retry: parseRetry(ownValue(source, 'retry'), `${path}.retry`, read),
  };
}

function checkEdges(nodes: ReadonlyMap<string, Parsed>, problems: ProblemList): void {
  let edges = 0;
  for (const { node, path } of nodes.values()) {
    const seen = new Set<string>();
    node.dependsOn.forEach((parent, index) => {
      edges += 1;
      const at = `${path}.dependsOn[${index}]`;
      if (!nodes.has(parent))
        problems.add('UNKNOWN_DEPENDENCY', at, `No node has the ID ${parent}`);
      if (seen.has(parent)) problems.add('DUPLICATE_DEPENDENCY', at, `${parent} is listed twice`);
      seen.add(parent);
    });
  }
  if (edges > limits.edges) {
    problems.add('LIMIT_EXCEEDED', 'nodes', `At most ${limits.edges} dependencies are allowed`);
  }
}

/** Kahn's algorithm, O(V + E). Also finds the depth and every ancestor of each node. */
function sortGraph(
  nodes: ReadonlyMap<string, Parsed>,
  problems: ProblemList,
): ReadonlyMap<string, ReadonlySet<string>> {
  const waitingFor = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const { node } of nodes.values()) {
    waitingFor.set(node.id, node.dependsOn.length);
    for (const parent of node.dependsOn) {
      children.set(parent, [...(children.get(parent) ?? []), node.id]);
    }
  }
  const depth = new Map<string, number>();
  const ancestors = new Map<string, Set<string>>();
  const order = [...nodes.keys()].filter((id) => waitingFor.get(id) === 0);
  for (const id of order) {
    // `order` grows while it is being read. Every parent is already complete at this point.
    const parents = nodes.get(id)?.node.dependsOn ?? [];
    const found = new Set(parents);
    for (const parent of parents) for (const older of ancestors.get(parent) ?? []) found.add(older);
    ancestors.set(id, found);
    depth.set(id, 1 + Math.max(0, ...parents.map((parent) => depth.get(parent) ?? 0)));
    for (const child of children.get(id) ?? []) {
      const remaining = (waitingFor.get(child) ?? 0) - 1;
      waitingFor.set(child, remaining);
      if (remaining === 0) order.push(child);
    }
  }
  if (order.length < nodes.size) {
    const stuck = [...nodes.keys()].filter((id) => !ancestors.has(id));
    problems.add(
      'GRAPH_CYCLE',
      'nodes',
      `These nodes are in a cycle or depend on one: ${stuck.slice(0, 10).join(', ')}`,
    );
  }
  if (Math.max(0, ...depth.values()) > limits.depth) {
    problems.add('LIMIT_EXCEEDED', 'nodes', `At most ${limits.depth} nodes may run in sequence`);
  }
  return ancestors;
}

function checkInputs(
  { node, path }: Parsed,
  ancestors: ReadonlySet<string>,
  problems: ProblemList,
) {
  for (const [field, value] of Object.entries(node.input)) {
    const at = `${path}.input.${field}`;
    if (!isReferenceWrapper(value)) {
      if (containsReference(value)) {
        problems.add('INVALID_REFERENCE', at, 'A $ref must be the whole value of an input field');
      }
      continue;
    }
    const reference = parseReference(value);
    if (reference === undefined) {
      problems.add('INVALID_REFERENCE', at, 'The $ref does not have a valid shape');
    } else if (reference.from === 'node' && !ancestors.has(reference.node)) {
      problems.add('INVALID_REFERENCE', at, `${reference.node} is not a prerequisite of this node`);
    }
  }
}

function compileNodes(
  nodes: ReadonlyMap<string, Parsed>,
  handlers: HandlerCatalog,
  problems: ProblemList,
): CompiledNode[] {
  const compiled: CompiledNode[] = [];
  for (const { node, path } of nodes.values()) {
    const handler = handlers.find(node.type, node.handlerVersion);
    if (handler === undefined) {
      const name = `${node.type} version ${node.handlerVersion}`;
      problems.add('UNKNOWN_HANDLER', `${path}.type`, `No handler is registered as ${name}`);
      continue;
    }
    const configProblems = new ProblemList();
    checkValue(handler.configSchema, node.config, `${path}.config`, configProblems);
    for (const problem of configProblems.toArray()) {
      problems.add('INVALID_CONFIG', problem.path, problem.message);
    }
    compiled.push({ ...node, effectClass: handler.effectClass });
  }
  return compiled;
}

function parseNodes(value: JsonValue | undefined, read: Reader, problems: ProblemList) {
  const parsed = new Map<string, Parsed>();
  if (!isJsonArray(value) || value.length === 0) {
    read.invalid('nodes', 'must be a list with at least one node');
    return parsed;
  }
  if (value.length > limits.nodes) {
    problems.add('LIMIT_EXCEEDED', 'nodes', `At most ${limits.nodes} nodes are allowed`);
    return parsed;
  }
  value.forEach((item, index) => {
    const path = `nodes[${index}]`;
    const node = parseNode(item, path, read);
    if (parsed.has(node.id) && node.id !== '') {
      problems.add('DUPLICATE_NODE', `${path}.id`, `${node.id} is already used`);
    }
    parsed.set(node.id, { node, path });
  });
  return parsed;
}

const anyObject: ValueSchema = { type: 'object' };

/**
 * Validates a draft and produces the immutable form that is published.
 * The caller enforces the size limit before parsing.
 */
export function compileWorkflow(
  input: unknown,
  handlers: HandlerCatalog,
): Result<CompiledWorkflow> {
  const problems = new ProblemList();
  const failed = (): Result<CompiledWorkflow> => ({ ok: false, problems: problems.toArray() });
  if (!isJson(input)) {
    problems.add('INVALID_DEFINITION', '', findJsonProblem(input) ?? 'is not valid JSON');
    return failed();
  }
  const read = new Reader(problems);
  const root = read.object(input, 'definition', [
    'schemaVersion',
    'inputSchema',
    'runTimeoutMs',
    'maxActiveTasks',
    'nodes',
  ]);
  if (ownValue(root, 'schemaVersion') !== 1) read.invalid('schemaVersion', 'must be 1');
  const runTimeoutMs = read.integer(root, 'runTimeoutMs', 'definition', {
    min: limits.runMs.min,
    max: limits.runMs.max,
    fallback: limits.runMs.default,
  });
  // Left out when absent, so that workflows without it keep their content hash.
  const active =
    ownValue(root, 'maxActiveTasks') === undefined
      ? {}
      : {
          maxActiveTasks: read.integer(root, 'maxActiveTasks', 'definition', {
            min: 1,
            max: limits.nodes,
          }),
        };
  const schema = ownValue(root, 'inputSchema');
  let inputSchema = anyObject;
  if (schema !== undefined && checkSchema(schema, 'inputSchema', problems)) {
    if (schema.type === 'object') inputSchema = schema;
    else problems.add('INVALID_SCHEMA', 'inputSchema.type', 'A run input must be an object');
  }
  const nodes = parseNodes(ownValue(root, 'nodes'), read, problems);
  // Graph checks assume well-formed nodes, so stop here if anything is malformed.
  if (!problems.isEmpty()) return failed();

  const compiled = compileNodes(nodes, handlers, problems);
  checkEdges(nodes, problems);
  if (!problems.isEmpty()) return failed();

  const ancestors = sortGraph(nodes, problems);
  if (!problems.isEmpty()) return failed();

  for (const parsed of nodes.values()) {
    checkInputs(parsed, ancestors.get(parsed.node.id) ?? new Set(), problems);
  }
  if (!problems.isEmpty()) return failed();
  return {
    ok: true,
    value: { schemaVersion: 1, inputSchema, runTimeoutMs, ...active, nodes: compiled },
  };
}

/** Checks a run's input against the published schema. */
export function checkRunInput(schema: ValueSchema, input: unknown): Result<JsonObject> {
  const problems = new ProblemList();
  if (!isJson(input)) {
    problems.add('INVALID_VALUE', 'input', findJsonProblem(input) ?? 'is not valid JSON');
  } else {
    checkValue(schema, input, 'input', problems);
    if (problems.isEmpty() && isJsonObject(input)) return { ok: true, value: input };
  }
  return { ok: false, problems: problems.toArray() };
}
