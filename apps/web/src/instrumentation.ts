/** Runs once at the start, so that a wrong setting stops the server and not the first visitor. */
export async function register(): Promise<void> {
  if (process.env['NEXT_RUNTIME'] !== 'nodejs') return;
  await import('./check-settings.ts');
  await import('./guard-requests.ts');
}
