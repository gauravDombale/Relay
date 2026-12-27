// Writes docs/api/openapi.json from the API's route schemas, and the console's types from that.
// Run it with: npm run openapi
import { writeFile } from 'node:fs/promises';
import openapiTS, { astToString } from 'openapi-typescript';
import { describeApi } from '@relay/api/openapi';

const root = new URL('../', import.meta.url);
const text = `${JSON.stringify(await describeApi(), null, 2)}\n`;
await writeFile(new URL('docs/api/openapi.json', root), text);
await writeFile(
  new URL('apps/web/src/api/schema.d.ts', root),
  astToString(await openapiTS(JSON.parse(text))),
);
