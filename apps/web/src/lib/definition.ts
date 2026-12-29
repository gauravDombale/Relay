import { isObject, withField, type JsonObject } from './json.ts';

/**
 * Changes a draft for the editor. A draft may be unfinished or hold fields that this console does
 * not know, so every function works on the JSON itself and leaves the rest of it alone.
 */

export interface DraftTask {
  readonly id: string;
  readonly type: string;
  readonly handlerVersion: number | undefined;
  readonly dependsOn: readonly string[];
  readonly config: JsonObject;
  readonly input: JsonObject;
  readonly retry: JsonObject;
  readonly timeoutMs: unknown;
}

/** The engine's own limit. A longer list cannot be published. */
export const mostTasks = 100;
export const taskIdPattern = /^[a-z][a-z0-9_-]{0,62}$/;

const isText = (value: unknown): value is string => typeof value === 'string';

function readTask(value: unknown): DraftTask | undefined {
  if (!isObject(value)) return undefined;
  const { id, type, handlerVersion, timeoutMs } = value;
  const { dependsOn = [], config = {}, input = {}, retry = {} } = value;
  if (!isText(id) || !isText(type)) return undefined;
  if (handlerVersion !== undefined && typeof handlerVersion !== 'number') return undefined;
  if (!Array.isArray(dependsOn) || !dependsOn.every(isText)) return undefined;
  if (!isObject(config) || !isObject(input) || !isObject(retry)) return undefined;
  return { id, type, handlerVersion, dependsOn, config, input, retry, timeoutMs };
}

/** Undefined if the draft has a shape that only its JSON can show. */
export function readTasks(definition: JsonObject): readonly DraftTask[] | undefined {
  const { nodes = [] } = definition;
  if (!Array.isArray(nodes) || nodes.length > mostTasks) return undefined;
  const tasks = nodes.map(readTask);
  return tasks.every((task) => task !== undefined) ? tasks : undefined;
}

function changeNodes(
  definition: JsonObject,
  change: (nodes: readonly unknown[]) => readonly unknown[],
): JsonObject {
  const { nodes = [] } = definition;
  return Array.isArray(nodes) ? withField(definition, 'nodes', change(nodes)) : definition;
}

/** Changes one field of a task. Undefined removes the field, so that the default applies. */
export const changeTask = (
  definition: JsonObject,
  index: number,
  field: string,
  value: unknown,
): JsonObject =>
  changeNodes(definition, (nodes) =>
    nodes.map((node, at) =>
      at === index && isObject(node) ? withField(node, field, value) : node,
    ),
  );

export function addTask(
  definition: JsonObject,
  task: { readonly type: string; readonly version: number },
  after: string | undefined,
): JsonObject {
  const taken = new Set((readTasks(definition) ?? []).map(({ id }) => id));
  const last = task.type.split('.').at(-1) ?? '';
  const name = taskIdPattern.test(last) ? last.slice(0, 50) : 'task';
  let id = name;
  for (let number = 2; taken.has(id); number += 1) id = `${name}-${number}`;
  return changeNodes(definition, (nodes) => [
    ...nodes,
    {
      id,
      type: task.type,
      handlerVersion: task.version,
      dependsOn: after === undefined ? [] : [after],
    },
  ]);
}

function changeParents(node: unknown, change: (parents: string[]) => string[]): unknown {
  if (!isObject(node) || !Array.isArray(node['dependsOn'])) return node;
  return withField(node, 'dependsOn', change(node['dependsOn'].filter(isText)));
}

/** Also removes the arrows from this task. References to its output stay, and the check finds them. */
export function removeTask(definition: JsonObject, index: number): JsonObject {
  const id = readTasks(definition)?.[index]?.id;
  return changeNodes(definition, (nodes) =>
    nodes
      .filter((_, at) => at !== index)
      .map((node) => changeParents(node, (parents) => parents.filter((parent) => parent !== id))),
  );
}

function renameReferences(input: unknown, from: string, to: string): unknown {
  if (!isObject(input)) return input;
  return Object.entries(input).reduce<JsonObject>((changed, [field, value]) => {
    const reference = isObject(value) ? value['$ref'] : undefined;
    if (!isObject(reference) || reference['node'] !== from) {
      return changed;
    }
    return withField(changed, field, { $ref: withField(reference, 'node', to) });
  }, input);
}

/** Why a task cannot have this name, or undefined if it can. */
export function refuseName(
  definition: JsonObject,
  index: number,
  name: string,
): string | undefined {
  if (!taskIdPattern.test(name)) {
    return 'Use lowercase letters, digits, - and _. Start with a letter.';
  }
  const taken = readTasks(definition)?.some(({ id }, at) => at !== index && id === name) ?? false;
  return taken ? 'Another task already has this name.' : undefined;
}

/** Renames a task everywhere: in the arrows and in the references to its output. */
export function renameTask(definition: JsonObject, index: number, to: string): JsonObject {
  const from = readTasks(definition)?.[index]?.id;
  if (from === undefined || refuseName(definition, index, to) !== undefined) return definition;
  return changeNodes(definition, (nodes) =>
    nodes.map((node, at) => {
      if (!isObject(node)) return node;
      const renamed = at === index ? withField(node, 'id', to) : node;
      const moved = changeParents(renamed, (parents) =>
        parents.map((parent) => (parent === from ? to : parent)),
      );
      if (!isObject(moved) || moved['input'] === undefined) return moved;
      return withField(moved, 'input', renameReferences(moved['input'], from, to));
    }),
  );
}

/** Every task that already waits for this one. Choosing one as a parent would close a circle. */
export function descendantsOf(tasks: readonly DraftTask[], id: string): ReadonlySet<string> {
  const found = new Set<string>();
  const open = [id];
  for (const parent of open) {
    for (const task of tasks) {
      if (found.has(task.id) || !task.dependsOn.includes(parent)) continue;
      found.add(task.id);
      open.push(task.id);
    }
  }
  return found;
}

/** The task that a problem's path points to, for example `nodes[2].timeoutMs`. */
export function taskOfPath(path: string): number | undefined {
  const index = /^nodes\[(\d{1,3})\]/.exec(path)?.[1];
  return index === undefined ? undefined : Number(index);
}
