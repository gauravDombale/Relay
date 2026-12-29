import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { follow, type FollowOptions, type StreamEnd } from '@relay/web/follow';

type Step = number | StreamEnd;

/**
 * Runs `follow` against scripted answers. Data is a list of numbers. Each stream is a list of
 * events and how it ends. The log shows every action in order.
 */
async function run(
  loads: (readonly number[] | Error)[],
  streams: readonly (readonly Step[])[],
  changes: Partial<FollowOptions<readonly number[], number>> = {},
) {
  const log: string[] = [];
  const controller = new AbortController();
  const waiting = [...streams];
  let time = 0;
  await follow<readonly number[], number>({
    load: (previous) => {
      log.push(`load after ${previous === undefined ? 'nothing' : String(previous.at(-1))}`);
      const next = loads.shift();
      assert.ok(next, 'no more loads were expected');
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    },
    update: (current, news) => {
      log.push(`add ${news.join('+')}`);
      return Promise.resolve([...current, ...news]);
    },
    open: (current, { onNews, onEnd }) => {
      log.push(`listen after ${current.at(-1) ?? 'nothing'}`);
      const steps = waiting.shift();
      assert.ok(steps, 'no more streams were expected');
      for (const step of steps) {
        if (typeof step === 'number') onNews(step);
        else onEnd(step);
      }
    },
    onData: (data) => log.push(`show ${data.join(',')}`),
    onError: (error) => log.push(`problem ${(error as Error).message}`),
    isFinal: (data) => data.includes(99),
    isTemporary: (error) => !(error instanceof RangeError),
    intervalMs: 2_000,
    refusedMs: 5_000,
    now: () => time,
    sleep: (ms) => {
      time += ms;
      log.push(`wait ${ms}`);
      return Promise.resolve();
    },
    visible: () => Promise.resolve(),
    signal: controller.signal,
    ...changes,
  });
  return log;
}

describe('follow', () => {
  it('reads once, listens, and reads again when the run has ended', async () => {
    assert.deepEqual(await run([[1], [1, 2, 3, 99]], [[2, 3, 'FINISHED']]), [
      'load after nothing',
      'show 1',
      'listen after 1',
      'add 2+3',
      'show 1,2,3',
      'load after 3',
      'show 1,2,3,99',
    ]);
  });

  it('does not listen to a run that has already finished', async () => {
    assert.deepEqual(await run([[1, 99]], []), ['load after nothing', 'show 1,99']);
  });

  it('reads at once after a loss, and waits before it listens again', async () => {
    const log = await run([[1], [1, 2], [1, 2, 3, 99]], [['LOST'], [3, 'FINISHED']]);
    assert.deepEqual(log.slice(2), [
      'listen after 1',
      'load after 1',
      'show 1,2',
      'wait 2000',
      'listen after 2',
      'add 3',
      'show 1,2,3',
      'load after 3',
      'show 1,2,3,99',
    ]);
  });

  it('polls after a refusal, and tries the stream again later', async () => {
    const log = await run([[1], [1], [1], [1], [1, 99]], [['REFUSED'], ['FINISHED']]);
    assert.deepEqual(
      log.filter((line) => !line.startsWith('show')),
      [
        'load after nothing',
        'listen after 1',
        'load after 1',
        'wait 2000',
        'load after 1',
        'wait 2000',
        'load after 1',
        'wait 2000',
        'load after 1',
      ],
    );
    const longer = await run([[1], [1], [1], [1], [1], [1, 99]], [['REFUSED'], ['FINISHED']]);
    assert.equal(longer.filter((line) => line.startsWith('listen')).length, 2);
  });

  it('starts from nothing when events are missing', async () => {
    const log = await run(
      [
        [5, 6],
        [7, 99],
      ],
      [['RESYNC']],
    );
    assert.deepEqual(log.slice(2), ['listen after 6', 'load after nothing', 'show 7,99']);
  });

  it('reports a problem through reading, waits longer each time, and recovers', async () => {
    const down = () => new Error('down');
    const log = await run([[1], down(), down(), [1, 99]], [[2, 'LOST']], {
      update: () => Promise.reject(down()),
    });
    assert.deepEqual(log.slice(2), [
      'listen after 1',
      'load after 1',
      'problem down',
      'wait 4000',
      'load after 1',
      'problem down',
      'wait 8000',
      'load after 1',
      'show 1,99',
    ]);
    assert.deepEqual(await run([new RangeError('no access')], []), [
      'load after nothing',
      'problem no access',
    ]);
  });

  it('takes together what arrives during an update', async () => {
    const taken: string[] = [];
    let send: ((event: number) => void) | undefined;
    let end: ((reason: StreamEnd) => void) | undefined;
    await run([[1], [1, 99]], [], {
      open: (_, handlers) => {
        send = handlers.onNews;
        end = handlers.onEnd;
        send(2);
      },
      update: async (current, news) => {
        taken.push(news.join('+'));
        if (taken.length === 1) {
          for (const event of [3, 4, 5]) send?.(event);
          await Promise.resolve();
          end?.('FINISHED');
        }
        return [...current, ...news];
      },
    });
    assert.deepEqual(taken, ['2', '3+4+5'], 'nothing is lost, also when the end came first');
  });

  it('closes the stream when it ends, and when the page has gone', async () => {
    let closed = 0;
    const count = (signal: AbortSignal) => {
      signal.addEventListener('abort', () => (closed += 1));
    };
    await run([[1], [1, 99]], [], {
      open: (_, { onEnd }, signal) => {
        count(signal);
        onEnd('FINISHED');
      },
    });
    assert.equal(closed, 1);
    const page = new AbortController();
    const log = await run([[1]], [], {
      signal: page.signal,
      open: (_, _handlers, signal) => {
        count(signal);
        setImmediate(() => {
          page.abort();
        });
      },
    });
    assert.equal(closed, 2);
    assert.deepEqual(log, ['load after nothing', 'show 1']);
  });
});
