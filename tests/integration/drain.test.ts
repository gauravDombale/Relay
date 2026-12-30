import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { TestEngine, waitFor, type TestNode } from '../support/engine.ts';
import {
  environment,
  freePort,
  services,
  startProcess,
  type Service,
} from '../support/processes.ts';

const work = { durationMs: 100 };
const nodes: TestNode[] = [
  { id: 'first', config: work },
  ...['x', 'y', 'z'].map((id) => ({ id, dependsOn: ['first'], config: work })),
  { id: 'last', dependsOn: ['x', 'y', 'z'], config: work },
];

it('every program can be replaced while runs keep arriving, and nobody notices', async (t) => {
  const engine = await TestEngine.start();
  t.after(() => engine.stop());
  const launch = async (service: Service) => {
    const port = await freePort();
    const { child, exited, output } = startProcess(service, {
      ...environment(engine.api.database, service, port),
      ...(service === 'api' && { REQUESTS_PER_MINUTE: '1000000' }),
    });
    t.after(() => child.kill('SIGKILL'));
    const origin = `http://127.0.0.1:${port}`;
    await waitFor(`the ${service}`, async () => {
      assert.equal(child.exitCode, null, output());
      const answer = await fetch(`${origin}/health/ready`).catch(() => undefined);
      return answer?.status === 200 || undefined;
    });
    return { child, exited, output, origin };
  };
  const live = {
    api: [await launch('api'), await launch('api')],
    scheduler: [await launch('scheduler')],
    worker: [await launch('worker'), await launch('worker')],
  };
  const tenant = await engine.tenant();
  const [first] = await engine.runs(tenant, nodes);
  const found = await engine.api.database.admin(
    'SELECT workflow_id FROM relay.workflow_runs WHERE id = $1',
    [first],
  );
  const path = `/api/v1/tenants/${tenant.id}/workflows/${String(found.rows[0]?.['workflow_id'])}/runs`;
  const { secret } = await engine.api.tokenFor(tenant.owner, tenant.id, ['run:write']);

  // A client as it should be: without an answer, it asks the next API with the same key.
  const accepted: string[] = [];
  const answers: Record<string, number> = {};
  let turn = 0;
  const startRun = async (): Promise<void> => {
    const headers = {
      authorization: `Bearer ${secret}`,
      'content-type': 'application/json',
      'idempotency-key': randomUUID(),
    };
    for (let attempt = 0; attempt < 5; attempt += 1) {
      turn += 1;
      const { origin } = live.api[turn % live.api.length] ?? assert.fail();
      const answer = await fetch(origin + path, { method: 'POST', headers, body: '{"input":{}}' })
        .then(async (response) => ({
          status: String(response.status),
          body: (await response.json()) as { id: string },
        }))
        .catch((error: unknown) => {
          const cause = error instanceof Error ? (error.cause as { code?: string }) : undefined;
          return { status: cause?.code ?? String(error), body: undefined };
        });
      answers[answer.status] = (answers[answer.status] ?? 0) + 1;
      if (answer.status === '202' && answer.body) {
        accepted.push(answer.body.id);
        return;
      }
    }
  };
  const stopSending = new AbortController();
  t.after(() => {
    stopSending.abort();
  });
  const requests: Promise<void>[] = [];
  const generator = (async () => {
    while (!stopSending.signal.aborted) {
      requests.push(startRun());
      await delay(30);
    }
  })();

  // The replacement starts first, as in a rolling upgrade.
  const stopped: Record<string, number> = {};
  for (const service of services) {
    for (const old of [...live[service]]) {
      live[service].push(await launch(service));
      if (service === 'worker') {
        await waitFor('a busy worker', async () => {
          const metrics = await (await fetch(`${old.origin}/metrics`)).text();
          return Number(/^relay_worker_running_tasks (\d+)$/m.exec(metrics)?.[1]) >= 5 || undefined;
        });
      }
      // Half of these go to the API that is about to stop.
      for (let count = 0; count < 20; count += 1) requests.push(startRun());
      if (service === 'api') await delay(5);
      const beganAt = performance.now();
      old.child.kill('SIGTERM');
      assert.deepEqual(await old.exited, { code: 0, signal: null }, old.output().slice(-2_000));
      stopped[service] = Math.max(stopped[service] ?? 0, performance.now() - beganAt);
      live[service] = live[service].filter((one) => one !== old);
      assert.match(old.output(), /shutdown finished/);
      assert.doesNotMatch(old.output(), /abandoning tasks|"level":"error"/);
    }
  }
  stopSending.abort();
  await generator;
  await Promise.all(requests);
  assert.equal(accepted.length, requests.length, JSON.stringify(answers));
  assert.equal(new Set(accepted).size, accepted.length);
  t.diagnostic(`${accepted.length} runs, answers ${JSON.stringify(answers)}`);
  t.diagnostic(`longest stop in ms ${JSON.stringify(stopped)}`);

  await waitFor('all runs to finish', async () => {
    const open = await engine.api.database.admin(
      'SELECT 1 FROM relay.workflow_runs WHERE finished_at IS NULL LIMIT 1',
    );
    return open.rows.length === 0 || undefined;
  });
  const outcome = await engine.api.database.admin(
    `SELECT count(DISTINCT run_id)::integer AS runs, count(*)::integer AS attempts,
       count(*) FILTER (WHERE outcome = 'SUCCEEDED')::integer AS succeeded
     FROM relay.task_attempts WHERE run_id = ANY ($1)`,
    [accepted],
  );
  // One attempt for each task: no worker left anything behind.
  const tasks = accepted.length * nodes.length;
  assert.deepEqual(outcome.rows[0], {
    runs: accepted.length,
    attempts: tasks,
    succeeded: tasks,
  });
  // A repeated request never made a second run. The first one only prepared the workflow.
  const stored = await engine.api.database.admin(
    'SELECT count(*)::integer AS count FROM relay.workflow_runs',
  );
  assert.equal(stored.rows[0]?.['count'], accepted.length + 1);
  await engine.assertConsistent();
});
