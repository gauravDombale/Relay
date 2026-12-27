import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Linter } from 'eslint';
import tseslint from 'typescript-eslint';
import { boundaryConfigs } from '../../eslint.boundaries.js';

function violations(filename: string, code: string): string[] {
  const linter = new Linter();
  const messages = linter.verify(
    code,
    [
      { files: ['**/*.ts'], languageOptions: { parser: tseslint.parser as Linter.Parser } },
      ...boundaryConfigs,
    ],
    { filename },
  );
  return messages.map((message) => message.ruleId ?? `parse error: ${message.message}`);
}

const forbidden: [string, string][] = [
  ['packages/domain/src/a.ts', "import pg from 'pg';"],
  ['packages/domain/src/a.ts', "import { readFile } from 'node:fs/promises';"],
  ['packages/domain/src/a.ts', "import { x } from '@relay/persistence';"],
  ['packages/domain/src/a.ts', 'export const at = Date.now();'],
  ['packages/domain/src/a.ts', 'export const at = new Date();'],
  ['packages/domain/src/a.ts', 'export const r = Math.random();'],
  ['packages/domain/src/a.ts', "export const e = process.env['X'];"],
  ['packages/application/src/a.ts', "import { x } from '@relay/persistence';"],
  ['packages/persistence/src/a.ts', "import { x } from '@relay/api';"],
  ['apps/api/src/a.ts', "import { x } from '@relay/worker';"],
  ['apps/api/src/a.ts', "import { x } from '../../worker/src/main.ts';"],
  ['apps/api/src/a.ts', "import { x } from '@relay/config/dist/secret.js';"],
  ['apps/web/src/a.ts', "import { x } from '@relay/persistence';"],
];

for (const [file, code] of forbidden) {
  test(`${file} rejects: ${code}`, () => {
    assert.notDeepEqual(violations(file, code), []);
  });
}

const permitted: [string, string][] = [
  ['packages/domain/src/a.ts', "import { x } from './b.ts';\nexport const y = x;"],
  ['packages/application/src/a.ts', "import { x } from '@relay/domain';\nexport const y = x;"],
  [
    'apps/api/src/a.ts',
    "import { x } from '@relay/config';\nimport f from 'fastify';\nexport const y = [x, f];",
  ],
];

for (const [file, code] of permitted) {
  test(`${file} accepts: ${code.split('\n')[0] ?? ''}`, () => {
    assert.deepEqual(violations(file, code), []);
  });
}
