/** Places a workflow's tasks in columns, so that every arrow of a valid graph points right. */

export interface GraphTask {
  readonly id: string;
  readonly dependsOn: readonly string[];
}

export interface PlacedTask {
  readonly left: number;
  readonly top: number;
}

export interface Arrow {
  readonly from: number;
  readonly to: number;
  /** An SVG path. */
  readonly path: string;
  /** True for an arrow that closes a circle. Such a workflow cannot be published. */
  readonly backwards: boolean;
}

export interface Layout {
  readonly width: number;
  readonly height: number;
  /** In the order of the tasks that were given. */
  readonly tasks: readonly PlacedTask[];
  readonly arrows: readonly Arrow[];
}

export const taskWidth = 176;
export const taskHeight = 52;
const columnGap = 56;
const rowGap = 18;
/** The room for an arrow that passes a column. */
const laneHeight = 6;
const margin = 16;
const sweeps = 4;

interface Edge {
  readonly from: number;
  readonly to: number;
}

/** A task, or one step of an arrow that passes a column. */
interface Cell {
  readonly column: number;
  readonly isTask: boolean;
  readonly before: Cell[];
  readonly after: Cell[];
  /** Where it stands in its column: first its place in the order, then its middle in pixels. */
  position: number;
}

/** Drafts can name tasks that do not exist, repeat a name or depend on themselves. */
function readEdges(tasks: readonly GraphTask[]): Edge[] {
  const indexes = new Map<string, number>();
  tasks.forEach(({ id }, index) => {
    if (!indexes.has(id)) indexes.set(id, index);
  });
  return tasks.flatMap(({ dependsOn }, to) =>
    [...new Set(dependsOn)].flatMap((parent) => {
      const from = indexes.get(parent);
      return from === undefined || from === to ? [] : [{ from, to }];
    }),
  );
}

/** The longest way from a start. When only circles are left, the next task counts as a start. */
function findColumns(count: number, edges: readonly Edge[]): number[] {
  const children = Map.groupBy(edges, ({ from }) => from);
  const missing = Array.from({ length: count }, () => 0);
  for (const { to } of edges) missing[to] = (missing[to] ?? 0) + 1;
  const columns = Array.from({ length: count }, () => 0);
  const placed = new Set<number>();
  const ready = missing.flatMap((open, index) => (open === 0 ? [index] : []));
  let next = 0;
  while (placed.size < count) {
    let index = ready.shift();
    if (index === undefined) {
      while (placed.has(next)) next += 1;
      index = next;
    }
    if (placed.has(index)) continue;
    placed.add(index);
    for (const { to } of children.get(index) ?? []) {
      if (placed.has(to)) continue;
      columns[to] = Math.max(columns[to] ?? 0, (columns[index] ?? 0) + 1);
      missing[to] = (missing[to] ?? 0) - 1;
      if (missing[to] === 0) ready.push(to);
    }
  }
  return columns;
}

/** Puts every cell near the middle of its neighbours, which removes most crossings. */
function sortColumns(columns: readonly Cell[][]): void {
  const settle = (column: Cell[], side: 'before' | 'after') => {
    const wish = new Map(
      column.map((cell) => {
        const near = cell[side];
        const sum = near.reduce((total, { position }) => total + position, 0);
        return [cell, near.length === 0 ? cell.position : sum / near.length];
      }),
    );
    column.sort((a, b) => (wish.get(a) ?? 0) - (wish.get(b) ?? 0));
    column.forEach((cell, index) => {
      cell.position = index;
    });
  };
  for (let sweep = 0; sweep < sweeps; sweep += 1) {
    for (const column of columns) settle(column, 'before');
    for (const column of columns.toReversed()) settle(column, 'after');
  }
}

const columnLeft = (column: number): number => margin + column * (taskWidth + columnGap);

export function layOut(tasks: readonly GraphTask[]): Layout {
  const edges = readEdges(tasks);
  const columnOf = findColumns(tasks.length, edges);
  const columns: Cell[][] = Array.from({ length: Math.max(0, ...columnOf) + 1 }, () => []);
  const addCell = (column: number, isTask: boolean): Cell => {
    const cells = columns[column] ?? [];
    const cell = { column, isTask, before: [], after: [], position: cells.length };
    cells.push(cell);
    return cell;
  };
  const cells = columnOf.map((column) => addCell(column, true));
  const routes = edges.flatMap(({ from, to }) => {
    const [start, end] = [cells[from], cells[to]];
    if (start === undefined || end === undefined) return [];
    const route = [start];
    for (let column = start.column + 1; column < end.column; column += 1) {
      route.push(addCell(column, false));
    }
    route.push(end);
    const backwards = end.column <= start.column;
    if (!backwards) {
      route.slice(1).forEach((cell, index) => {
        const previous = route[index];
        previous?.after.push(cell);
        if (previous) cell.before.push(previous);
      });
    }
    return [{ from, to, route, backwards }];
  });
  sortColumns(columns);

  const sizeOf = ({ isTask }: Cell) => (isTask ? taskHeight : laneHeight);
  const heights = columns.map((column) =>
    column.reduce((sum, cell) => sum + sizeOf(cell) + rowGap, -rowGap),
  );
  const tallest = Math.max(taskHeight, ...heights);
  columns.forEach((column, index) => {
    let top = margin + (tallest - (heights[index] ?? 0)) / 2;
    for (const cell of column) {
      cell.position = top + sizeOf(cell) / 2;
      top += sizeOf(cell) + rowGap;
    }
  });
  return {
    width: columnLeft(columns.length) - columnGap + margin,
    height: tallest + 2 * margin,
    tasks: cells.map(({ column, position }) => ({
      left: columnLeft(column),
      top: position - taskHeight / 2,
    })),
    arrows: routes.map(({ from, to, route, backwards }) => ({
      from,
      to,
      backwards,
      path: drawRoute(route),
    })),
  };
}

/** From the right side of the first cell to the left side of the last, level at every cell. */
function drawRoute(route: readonly Cell[]): string {
  return route
    .slice(1)
    .map((cell, index) => {
      const previous = route[index] ?? cell;
      const x1 = columnLeft(previous.column) + taskWidth;
      const x2 = columnLeft(cell.column);
      const bend = Math.max(columnGap / 2, Math.abs(x2 - x1) / 4);
      const [y1, y2] = [previous.position, cell.position];
      const start = index === 0 ? `M${x1} ${y1}` : '';
      const across = cell.isTask ? '' : `H${x2 + taskWidth}`;
      return `${start}C${x1 + bend} ${y1} ${x2 - bend} ${y2} ${x2} ${y2}${across}`;
    })
    .join('');
}
