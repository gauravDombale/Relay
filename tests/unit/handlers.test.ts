import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { handlerDescriptors } from '@relay/contracts';
import { createRegistry, TaskError, type TaskContext } from '@relay/task-sdk';
import { ApplicationError, type DemoProvider } from '@relay/application';
import { demoHandlers, providerHandlers } from '@relay/worker/handlers';

const unused: DemoProvider = {
  notify: () => assert.fail(),
  charge: () => assert.fail(),
};
const registry = createRegistry([...demoHandlers, ...providerHandlers(unused)]);
const context = (overrides: Partial<TaskContext> = {}): TaskContext => ({
  tenantId: 't',
  runId: 'r',
  taskId: 'k',
  nodeId: 'n',
  attempt: 1,
  config: {},
  idempotencyKey: 'key',
  signal: new AbortController().signal,
  logger: { info: () => undefined, warn: () => undefined },
  ...overrides,
});
const run = (type: string, input: object, overrides?: Partial<TaskContext>) => {
  const handler = registry.find(type, 1);
  assert.ok(handler);
  return handler({ ...input }, context(overrides));
};

describe('the handler registry', () => {
  it('implements everything that a workflow may be published with', () => {
    const described = handlerDescriptors.map(({ type, version }) => ({ type, version }));
    assert.deepEqual(registry.supported, described);
  });

  it('refuses unknown, unknown-version and repeated handlers', () => {
    const [first] = demoHandlers;
    assert.ok(first);
    assert.throws(() => createRegistry([{ ...first, type: 'demo.unknown' }]), /not described/);
    assert.throws(() => createRegistry([{ ...first, version: 9 }]), /not described/);
    assert.throws(() => createRegistry([first, first]), /registered twice/);
    assert.equal(registry.find('demo.fetch', 2), undefined);
    assert.equal(registry.find('__proto__', 1), undefined);
  });
});

describe('the demo handlers', () => {
  it('pass data along the demo workflow', async () => {
    const { body } = await run('demo.fetch', { url: 'https://example.test' });
    assert.equal(body, 'Contents of https://example.test');
    assert.deepEqual(await run('demo.extract', { body }), { words: 3 });
    assert.deepEqual(await run('demo.classify', { body }), { label: 'short' });
    assert.deepEqual(await run('demo.notify', {}), { deliveredAs: 'key' });
  });

  it('fail the configured number of attempts, then succeed', async () => {
    const config = { failFirstAttempts: 2 };
    for (const attempt of [1, 2]) {
      await assert.rejects(run('demo.fetch', {}, { config, attempt }), (error) => {
        assert.ok(error instanceof TaskError);
        assert.equal(error.code, 'TRANSIENT');
        return true;
      });
    }
    await run('demo.fetch', {}, { config, attempt: 3 });
  });

  it('stop at once when aborted', async () => {
    const controller = new AbortController();
    const pending = run(
      'demo.fetch',
      {},
      { config: { durationMs: 60_000 }, signal: controller.signal },
    );
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
  });
});

describe('the provider handlers', () => {
  const asking = (provider: Partial<DemoProvider>) =>
    createRegistry(providerHandlers({ ...unused, ...provider }));
  const call = (type: string, provider: Partial<DemoProvider>, overrides?: Partial<TaskContext>) =>
    (asking(provider).find(type, 2) ?? assert.fail())({ to: 'x' }, context(overrides));

  it('send the same key for every attempt', async () => {
    const seen: unknown[] = [];
    const notify: DemoProvider['notify'] = (...sent) => {
      seen.push(sent);
      return Promise.resolve({ receipt: 'r', duplicate: seen.length > 1 });
    };
    assert.deepEqual(await call('demo.notify', { notify }), { receipt: 'r', deduplicated: false });
    assert.deepEqual(await call('demo.notify', { notify }, { attempt: 2 }), {
      receipt: 'r',
      deduplicated: true,
    });
    assert.deepEqual(seen, [
      ['key', { to: 'x' }],
      ['key', { to: 'x' }],
    ]);
  });

  it('never claim that a failed call had no effect', async () => {
    for (const [code, expected] of [
      ['TEMPORARILY_UNAVAILABLE', 'TRANSIENT'],
      ['IDEMPOTENCY_MISMATCH', 'PERMANENT'],
    ] as const) {
      const fails = () => Promise.reject(new ApplicationError(code, 'x'));
      for (const type of ['demo.notify', 'demo.charge']) {
        await assert.rejects(call(type, { notify: fails, charge: fails }), (error) => {
          assert.ok(error instanceof TaskError);
          assert.equal(error.code, expected);
          assert.equal(error.effectNotPerformed, false);
          return true;
        });
      }
    }
  });
});
