import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  histogram,
  metric,
  processUse,
  spread,
  summarize,
  swappedBytes,
  warnings,
} from '../load/statistics.ts';

describe('the calculations of the load tests', () => {
  it('give percentiles that were really measured', () => {
    const values = Array.from({ length: 100 }, (_, index) => 100 - index);
    assert.deepEqual(summarize(values), { count: 100, p50: 50, p95: 95, p99: 99, max: 100 });
    assert.deepEqual(summarize([7]), { count: 1, p50: 7, p95: 7, p99: 7, max: 7 });
    assert.ok(Number.isNaN(summarize([]).p95), 'nothing measured is not zero');
  });

  it('count every value once', () => {
    const counts = histogram([0, 1, 1.1, 250, 251, 99_999]);
    assert.deepEqual(counts, { 1: 2, 2: 1, 250: 1, 500: 1, more: 1 });
  });

  it('show how far repetitions lie apart', () => {
    assert.deepEqual(spread([30, 10, 20]), { median: 20, min: 10, max: 30 });
    assert.deepEqual(spread([10, 20]), { median: 15, min: 10, max: 20 });
  });

  it('read a metric by its whole name', () => {
    const page = '# HELP a b\na_total 1\na{b="c"} 2.5\na 3\n';
    assert.equal(metric(page, 'a'), 3);
    assert.equal(metric(page, 'a{b="c"}'), 2.5);
    assert.throws(() => metric(page, 'b'), /no metric b/);
  });

  it('read the use of each process on macOS and Linux', () => {
    const found = processUse('  12   1:02.50  2048\n 345 1-01:00:01 1\n');
    assert.deepEqual(found.get(12), { cpu: 62.5, memory: 2_097_152 });
    assert.deepEqual(found.get(345), { cpu: 90_001, memory: 1_024 });
  });

  it('read what the system moved to disk', () => {
    const text =
      'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nSwapins:   2.\nSwapouts:  3.\n';
    assert.equal(swappedBytes(text), 5 * 16_384);
    assert.throws(() => swappedBytes('something else'), /unexpected/);
  });

  it('warn about everything that distorts a result, and about nothing else', () => {
    const good = {
      busyBefore: 0.05,
      busyDuring: 0.5,
      swappedMb: 0,
      lateness: summarize([1]),
      notSent: 0,
      onBattery: false,
    };
    assert.deepEqual(warnings(good), []);
    const bad = {
      busyBefore: 0.5,
      busyDuring: 0.95,
      swappedMb: 500,
      lateness: summarize([300]),
      notSent: 2,
      onBattery: true,
    };
    assert.equal(warnings(bad).length, Object.keys(bad).length);
  });
});
