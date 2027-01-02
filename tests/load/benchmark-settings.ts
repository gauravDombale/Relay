import assert from 'node:assert/strict';

/** The number in an option of a command. */
export const whole = (name: string, text: string): number => {
  assert.match(text, /^[1-9]\d{0,5}$/, `--${name} must be a positive whole number`);
  return Number(text);
};

/** The same as in staging, except that statements are counted. */
export const database = {
  memoryMb: 768,
  settings: [
    'shared_buffers=192MB',
    'max_connections=100',
    'shared_preload_libraries=pg_stat_statements',
  ],
};
