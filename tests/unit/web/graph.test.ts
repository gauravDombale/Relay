import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as fc from 'fast-check';
import { layOut, taskHeight, taskWidth, type GraphTask } from '@relay/web/graph';

const task = (id: string, ...dependsOn: string[]): GraphTask => ({ id, dependsOn });

/** Any list of tasks. With `valid`, each depends only on earlier ones, as in a published graph. */
const graphs = (valid: boolean) =>
  fc
    .array(fc.array(fc.nat(30), { maxLength: 4 }), { maxLength: 30 })
    .map((lists) =>
      lists.map((parents, index) =>
        task(
          `t${index}`,
          ...parents.filter((parent) => !valid || parent < index).map((parent) => `t${parent}`),
        ),
      ),
    );

function assertNoOverlap(tasks: readonly GraphTask[]): void {
  const { tasks: placed, width, height } = layOut(tasks);
  assert.equal(placed.length, tasks.length);
  placed.forEach((a, index) => {
    assert.ok(a.left >= 0 && a.left + taskWidth <= width, 'inside the drawing');
    assert.ok(a.top >= 0 && a.top + taskHeight <= height, 'inside the drawing');
    for (const b of placed.slice(index + 1)) {
      const apart = Math.abs(a.left - b.left) >= taskWidth || Math.abs(a.top - b.top) >= taskHeight;
      assert.ok(apart, `overlap: ${JSON.stringify([a, b])}`);
    }
  });
}

describe('layOut', () => {
  it('puts the branches of a diamond above each other, between start and end', () => {
    const { tasks, arrows } = layOut([
      task('fetch'),
      task('extract', 'fetch'),
      task('classify', 'fetch'),
      task('notify', 'extract', 'classify'),
    ]);
    const [fetch, extract, classify, notify] = tasks;
    assert.ok(fetch && extract && classify && notify);
    assert.ok(fetch.left < extract.left && extract.left < notify.left);
    assert.equal(extract.left, classify.left);
    assert.ok(extract.top < classify.top);
    assert.equal(fetch.top, notify.top);
    assert.deepEqual(
      arrows.map(({ from, to }) => [from, to]),
      [
        [0, 1],
        [0, 2],
        [1, 3],
        [2, 3],
      ],
    );
  });

  it('leads a long arrow around the tasks between its ends', () => {
    const { tasks, arrows } = layOut([task('a'), task('b', 'a'), task('c', 'b', 'a')]);
    const [, middle] = tasks;
    const long = arrows.find(({ from, to }) => from === 0 && to === 2);
    assert.ok(middle && long);
    const passes = [...long.path.matchAll(/ ([\d.]+)H/g)].map(([, y]) => Number(y));
    assert.equal(passes.length, 1);
    for (const y of passes) assert.ok(y < middle.top || y > middle.top + taskHeight, `${y}`);
  });

  it('removes a crossing that the order of the tasks would cause', () => {
    const { tasks } = layOut([task('a'), task('b'), task('x', 'b'), task('y', 'a')]);
    const [a, b, x, y] = tasks;
    assert.ok(a && b && x && y);
    assert.equal(a.top < b.top, y.top < x.top);
  });

  it('never puts one task on another, and every arrow of a valid graph points right', async () => {
    await fc.assert(
      fc.property(graphs(true), (tasks) => {
        assertNoOverlap(tasks);
        const { arrows, tasks: placed } = layOut(tasks);
        for (const { from, to, backwards } of arrows) {
          assert.ok((placed[from]?.left ?? 0) < (placed[to]?.left ?? 0));
          assert.equal(backwards, false);
        }
      }),
    );
  });

  it('also draws a draft with circles, missing tasks and repeated names', async () => {
    const circle = layOut([task('a', 'b'), task('b', 'a')]);
    assert.equal(circle.arrows.filter(({ backwards }) => backwards).length, 1);
    assert.deepEqual(layOut([task('a', 'gone', 'a')]).arrows, []);
    assertNoOverlap([task('a'), task('a'), task('b', 'a', 'a')]);
    await fc.assert(fc.property(graphs(false), assertNoOverlap));
  });

  it('draws the largest graph that may be published', () => {
    const tasks = Array.from({ length: 100 }, (_, index) =>
      task(
        `t${index}`,
        ...[1, 2, 7, 20, 45].filter((back) => back <= index).map((back) => `t${index - back}`),
      ),
    );
    assertNoOverlap(tasks);
    assertNoOverlap([]);
  });
});
