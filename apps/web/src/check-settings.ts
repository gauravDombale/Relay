import { readSettings } from './lib/settings.ts';

try {
  readSettings(process.env);
} catch (error) {
  // Next would report the error and keep running, without ever answering.
  process.stderr.write(`${error instanceof Error ? error.message : 'Invalid settings'}\n`);
  process.exit(1);
}
