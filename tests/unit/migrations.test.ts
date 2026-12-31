import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { it } from 'node:test';
import { requiredMigration } from '@relay/persistence';

it('a program is only ready with the newest migration of its version', () => {
  const files = readdirSync('packages/persistence/migrations').sort();
  assert.equal(`${requiredMigration}.sql`, files.at(-1));
});
