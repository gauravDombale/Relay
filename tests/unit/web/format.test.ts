import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bytes, timeIn, duration, tickLabel, ticks } from '@relay/web/format';
import { contentSecurityPolicy, readSettings, visitorAddress } from '@relay/web/settings';

it('writes durations without losing or inventing a unit', () => {
  const cases: [number, string][] = [
    [-5, '0.0 s'],
    [440, '0.4 s'],
    [59_940, '59.9 s'],
    [59_960, '1 min 0 s'],
    [245_000, '4 min 5 s'],
    [3_599_600, '1 h 0 min'],
    [7_380_000, '2 h 3 min'],
  ];
  for (const [ms, text] of cases) assert.equal(duration(ms), text);
});

it('puts few, round ticks on every time axis', () => {
  assert.deepEqual(ticks(5_300).map(tickLabel), ['0', '1 s', '2 s', '3 s', '4 s', '5 s']);
  assert.deepEqual(ticks(95_000).map(tickLabel), ['0', '30 s', '1 min', '1 min 30 s']);
  assert.deepEqual(ticks(5_400_000).map(tickLabel), [
    '0',
    '15 min',
    '30 min',
    '45 min',
    '1 h',
    '1 h 15 min',
    '1 h 30 min',
  ]);
  for (const span of [1, 1_000, 59_999, 3_600_000, 86_400_000, 30 * 86_400_000]) {
    assert.ok(ticks(span).length <= 7, String(span));
  }
});

it('refuses settings that would send requests somewhere unexpected', () => {
  assert.deepEqual(readSettings({ API_ORIGIN: 'http://api:3000' }), {
    apiOrigin: 'http://api:3000',
    devLogin: false,
    trustedProxies: [],
  });
  for (const value of [
    undefined,
    '',
    'api:3000',
    'file:///etc',
    'http://api:3000/v1',
    'http://u:p@api',
  ]) {
    assert.throws(() => readSettings({ API_ORIGIN: value }), /API_ORIGIN/);
  }
  assert.throws(
    () => readSettings({ API_ORIGIN: 'http://api:3000', DEV_LOGIN: 'yes' }),
    /DEV_LOGIN/,
  );
});

it('allows only scripts with the nonce, and eval only in development', () => {
  const policy = contentSecurityPolicy('abc', false);
  assert.match(policy, /script-src 'self' 'nonce-abc' 'strict-dynamic';/);
  assert.match(policy, /default-src 'none'/);
  assert.match(policy, /frame-ancestors 'none'/);
  assert.doesNotMatch(policy, /unsafe/);
  assert.match(contentSecurityPolicy('abc', true), /'unsafe-eval'/);
});

describe('an amount of data', () => {
  it('is short, and never shows a thousand of a unit', () => {
    const cases: [number, string][] = [
      [0, '0 bytes'],
      [999, '999 bytes'],
      [1_000, '1 kB'],
      [1_540, '1.5 kB'],
      [99_960, '100 kB'],
      [999_499, '999 kB'],
      [999_600, '1 MB'],
      [5_368_709_120, '5.4 GB'],
      [3e15, '3000 TB'],
    ];
    for (const [count, text] of cases) assert.equal(bytes(count), text);
  });
});

describe('a time in another zone', () => {
  it('uses the clocks there, and gives up on a zone that the browser does not know', () => {
    const at = '2026-12-29T07:58:00.000000Z';
    assert.match(timeIn(at, 'Asia/Tokyo', 'en-GB') ?? '', /29 Dec 2026.*16:58/);
    assert.equal(timeIn(at, 'Mars/Olympus', 'en-GB'), undefined);
  });
});

it('only a named proxy may report the address of a visitor', () => {
  const proxies = ['10.0.0.2', 'fd00::2'];
  const real = '198.51.100.7';
  // Somebody else is connected: whatever they claim is replaced.
  for (const claim of [undefined, real, `${real}, 10.0.0.2`, ['10.0.0.2']]) {
    assert.equal(visitorAddress('::ffff:203.0.113.9', claim, proxies), '203.0.113.9');
    assert.equal(visitorAddress('10.0.0.2', claim, []), '10.0.0.2');
  }
  assert.equal(visitorAddress('::ffff:10.0.0.2', real, proxies), real);
  assert.equal(visitorAddress('fd00::2', '2001:db8::1', proxies), '2001:db8::1');
  // What stands before the proxy's own entry came from the visitor.
  assert.equal(visitorAddress('10.0.0.2', `1.1.1.1, ${real}`, proxies), real);
  assert.equal(visitorAddress('10.0.0.2', ['1.1.1.1', real], proxies), real);
  for (const nonsense of [undefined, '', 'unknown', `${real},`, '1.2.3.4:80', "' OR 1=1"]) {
    assert.equal(visitorAddress('10.0.0.2', nonsense, proxies), '10.0.0.2');
  }
  assert.equal(visitorAddress(undefined, real, proxies), '');

  const api = { API_ORIGIN: 'http://api:3000' };
  assert.deepEqual(
    readSettings({ ...api, TRUSTED_PROXIES: ' 10.0.0.2, fd00::2' }).trustedProxies,
    proxies,
  );
  for (const value of ['proxy', '10.0.0.0/8', '10.0.0.2;10.0.0.3', '*']) {
    assert.throws(() => readSettings({ ...api, TRUSTED_PROXIES: value }), /TRUSTED_PROXIES/);
  }
});
