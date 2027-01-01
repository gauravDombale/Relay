import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { it } from 'node:test';

// Values reach PostgreSQL as parameters. What is written into the text of a statement must be a
// constant of the same file, so that nothing from outside can become part of it.

/** Names of constants and of functions that take one. Somebody must look at each new name. */
const constants = [
  /^(workflow|draft|version|token|summary|run|task)Columns$/,
  /^(source|runTables)$/,
  /^(isoTime|errorOf)\('[\w.]+'\)$/,
  // Parameters that only ever get a literal: a table, a lock clause, a column or a function with its $1, $2.
  /^(table|lock)$/,
  /^(column|call)$/,
  /^isSilent$/,
];

it('nothing but constants is written into the text of a statement', async () => {
  const folders = ['packages', 'apps'];
  const files = (
    await Promise.all(
      folders.map(async (folder) =>
        (await readdir(folder, { recursive: true }))
          .filter((name) => /^[^/]+\/src\/.*\.tsx?$/.test(name))
          .map((name) => `${folder}/${name}`),
      ),
    )
  ).flat();
  const unknown: string[] = [];
  let seen = 0;
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    for (const [statement] of text.matchAll(/`[^`]*`/g)) {
      if (
        !/\b(SELECT|INSERT INTO|UPDATE|DELETE FROM|RETURNING|AS "|to_char|CASE WHEN)\b/.test(
          statement,
        )
      )
        continue;
      for (const [, inserted = ''] of statement.matchAll(/\$\{([^}]*)\}/g)) {
        seen += 1;
        if (!constants.some((known) => known.test(inserted))) unknown.push(`${file}: ${inserted}`);
      }
    }
  }
  assert.ok(seen > 20, `only ${seen} were found, so the search is broken`);
  assert.deepEqual(unknown, []);
});
