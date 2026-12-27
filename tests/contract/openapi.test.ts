import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import openapiTS, { astToString } from 'openapi-typescript';
import { describeApi } from '@relay/api/openapi';

test('docs/api/openapi.json matches the routes (update it with: npm run openapi)', async () => {
  const file = new URL('../../docs/api/openapi.json', import.meta.url);
  const committed: unknown = JSON.parse(await readFile(file, 'utf8'));
  const current: unknown = JSON.parse(JSON.stringify(await describeApi()));
  assert.deepEqual(current, committed);
  assert.ok(!JSON.stringify(current).includes('dev-login'));
});

test("the console's types match the document (update them with: npm run openapi)", async () => {
  const committed = await readFile(
    new URL('../../apps/web/src/api/schema.d.ts', import.meta.url),
    'utf8',
  );
  const document = JSON.stringify(await describeApi());
  assert.equal(astToString(await openapiTS(document)), committed);
});
