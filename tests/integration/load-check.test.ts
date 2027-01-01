import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { verify } from '../load/scenario.ts';
import { TestEngine } from '../support/engine.ts';

it('a load test fails if a run is lost, unfinished, or finished with a missing task', async (t) => {
  const engine = await TestEngine.start();
  t.after(() => engine.stop());
  const tenant = await engine.tenant();
  const worker = randomUUID();
  const [first = '', second = ''] = await engine.runs(tenant, [{ id: 'a' }], 2);
  const check = (runs: string[], tasks = 1) => verify(engine, runs, tasks);

  const [task] = await engine.claim(worker, 1);
  assert.ok(task);
  await engine.succeed(worker, task);
  const [done, open] = task.runId === first ? [first, second] : [second, first];
  assert.deepEqual(await check([done]).then(({ tasks, repeated }) => [tasks, repeated]), [1, 0]);

  await assert.rejects(check([done, open]), /did not succeed/);
  await assert.rejects(check([done, randomUUID()]), /is missing/);
  await assert.rejects(check([done], 2), /each task must be accepted once/);
  await assert.rejects(check([]), /nothing was measured/);
  await engine.api.database.admin('UPDATE relay.tenant_runtime SET open_runs = 7');
  await assert.rejects(check([done]), /tenant counters/);
});
