/** Hides what would be refused anyway. Only the API decides what a person may do (ADR 0006). */
export const canWrite = (role: string | undefined): boolean =>
  role === 'owner' || role === 'admin' || role === 'editor';
