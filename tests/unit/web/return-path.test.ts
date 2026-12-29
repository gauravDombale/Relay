import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as fc from 'fast-check';
import { readReturnPath, signInPath } from '@relay/web/return-path';

const page = '/t/0198c1de-0000-7000-8000-000000000001/runs?status=FAILED&from=2026-01-01';

describe('the page to show after signing in', () => {
  it('is kept with its search', () => {
    const query = new URLSearchParams(signInPath(page).split('?')[1]);
    assert.equal(readReturnPath(query.get('next')), page);
    assert.equal(signInPath('/'), '/sign-in');
  });

  it('is never another website, and never a part of the API', () => {
    const wrong = [
      undefined,
      ['/t/x'],
      '',
      '/',
      '//example.test/t/',
      'https://example.test/t/',
      'javascript:alert(1)',
      '/auth/logout',
      '/t/../auth/logout',
      '/t/../..//example.test',
      '/t/..\\\\example.test',
      '/t/%2e%2e/api/v1/me',
      `/t/${'x'.repeat(2_000)}`,
    ];
    for (const value of wrong) assert.equal(readReturnPath(value), undefined, String(value));
  });

  it('stays on this website, whatever the address says', async () => {
    const part = fc.constantFrom('/', '\\', '..', '.', '//', '%2e', '@', ':', '?', '#', 't', 'x.y');
    await fc.assert(
      fc.property(fc.array(part, { maxLength: 12 }), (parts) => {
        const path = readReturnPath(`/t/${parts.join('')}`);
        const { origin, pathname } = new URL(path ?? '/t/', 'https://relay.example');
        assert.equal(origin, 'https://relay.example');
        assert.ok(pathname.startsWith('/t/'), pathname);
      }),
    );
  });
});
