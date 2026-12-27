import { ApiError } from '../api/client.ts';

/** Says why there is nothing to see, or that what you see may be old. */
export function Notice({ error, stale }: { readonly error: unknown; readonly stale: boolean }) {
  if (error === undefined) return null;
  const refused = error instanceof ApiError && [403, 404].includes(error.status);
  if (refused) {
    return (
      <div className="notice" role="alert">
        <strong>Not found.</strong> It does not exist, or you do not have access to it.
      </div>
    );
  }
  return (
    <div className="notice" role="status">
      <strong>Relay does not answer.</strong> Trying again.
      {stale && ' What you see may be out of date.'}
    </div>
  );
}
