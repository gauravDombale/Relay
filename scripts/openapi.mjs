// Writes docs/api/openapi.json from the API's route schemas. Run it with: npm run openapi
import { writeFile } from 'node:fs/promises';
import { describeApi } from '@relay/api/openapi';

const target = new URL('../docs/api/openapi.json', import.meta.url);
await writeFile(target, `${JSON.stringify(await describeApi(), null, 2)}\n`);
