'use client';

import { useCallback, useState } from 'react';
import { answer, api, withoutBody } from '../api/client.ts';
import type { paths } from '../api/schema.d.ts';
import { Copyable } from './copy.tsx';
import { ConfirmButton } from './dialog.tsx';
import { Labelled, NumberField } from './fields.tsx';
import { Notice } from './notice.tsx';
import { Time } from './time.tsx';
import { useAction } from './use-action.ts';
import { useLeaveGuard } from './use-leave-guard.ts';
import { useLoaded } from './use-loaded.ts';
import { useSend } from './use-send.ts';

type Tokens = paths['/api/v1/tenants/{tenantId}/api-tokens'];
type Scope = Tokens['post']['requestBody']['content']['application/json']['scopes'][number];

const scopes: readonly { readonly scope: Scope; readonly words: string }[] = [
  { scope: 'workflow:read', words: 'Read workflows' },
  { scope: 'workflow:write', words: 'Change and publish workflows' },
  { scope: 'run:read', words: 'Read runs and schedules' },
  { scope: 'run:write', words: 'Start and control runs' },
];
const wordsOf = (scope: string): string =>
  scopes.find((known) => known.scope === scope)?.words ?? scope;

export function Tokens({ tenantId }: { readonly tenantId: string }) {
  const load = useCallback(
    async (signal: AbortSignal) => {
      const params = { path: { tenantId } };
      const request = api.GET('/api/v1/tenants/{tenantId}/api-tokens', { params, signal });
      const { data, serverTime } = await answer(request);
      return { tokens: data.items, serverTime };
    },
    [tenantId],
  );
  const { data, error, reload } = useLoaded(load);
  const send = useSend();
  return (
    <section aria-labelledby="tokens">
      <h2 id="tokens">API tokens</h2>
      <p className="muted">For programs. A token works in this workspace only.</p>
      <Notice error={error} stale={data !== undefined} />
      {data === undefined && error === undefined && <p className="muted">Loading</p>}
      {data?.tokens.length === 0 && <p>No API tokens here.</p>}
      {data !== undefined && data.tokens.length > 0 && (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Token</th>
                <th>May</th>
                <th>Created</th>
                <th>State</th>
                <th>Change</th>
              </tr>
            </thead>
            <tbody>
              {data.tokens.map(({ id, name, scopes: held, createdAt, expiresAt, revokedAt }) => (
                <tr key={id}>
                  <td>{name}</td>
                  <td>{held.map(wordsOf).join(', ')}</td>
                  <td>
                    <Time at={createdAt} />
                  </td>
                  <td>
                    {revokedAt !== null ? (
                      <>
                        Revoked <Time at={revokedAt} />
                      </>
                    ) : (
                      <>
                        {Date.parse(expiresAt) <= data.serverTime ? 'Expired' : 'Works until'}{' '}
                        <Time at={expiresAt} />
                      </>
                    )}
                  </td>
                  <td>
                    {revokedAt === null && (
                      <ConfirmButton
                        label="Revoke"
                        name={`Revoke ${name}`}
                        title={`Revoke ${name}?`}
                        confirm="Revoke the token"
                        unconfirmed="Relay did not confirm this. You can safely try again."
                        onSettled={reload}
                        act={() =>
                          send((options) =>
                            withoutBody(
                              api.DELETE('/api/v1/tenants/{tenantId}/api-tokens/{tokenId}', {
                                ...options,
                                params: { path: { tenantId, tokenId: id } },
                              }),
                            ),
                          )
                        }
                      >
                        <p>Programs that use it lose access. This cannot be undone.</p>
                      </ConfirmButton>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <CreateToken tenantId={tenantId} reload={reload} />
    </section>
  );
}

function CreateToken(props: { readonly tenantId: string; readonly reload: () => void }) {
  const { tenantId, reload } = props;
  const send = useSend();
  const { busy, message, run } = useAction();
  const [name, setName] = useState('');
  const [days, setDays] = useState<number | undefined>(90);
  const [chosen, setChosen] = useState<readonly Scope[]>([]);
  // Only here. It is never stored, and Relay itself keeps no copy that could be read.
  const [secret, setSecret] = useState<{ readonly name: string; readonly value: string }>();
  useLeaveGuard(secret !== undefined);

  const create = async () => {
    await run(async () => {
      const created = await send((options) =>
        api.POST('/api/v1/tenants/{tenantId}/api-tokens', {
          ...options,
          params: { path: { tenantId } },
          body: {
            name: name.trim(),
            scopes: [...chosen],
            ...(days !== undefined && { lifetimeDays: days }),
          },
        }),
      );
      setSecret({ name: created.name, value: created.secret });
      setName('');
      setChosen([]);
    }, 'Relay did not confirm this. If the token is in the list, revoke it, because its secret is lost.');
    reload();
  };

  if (secret !== undefined) {
    return (
      <div className="panel" role="alert">
        <h3>The secret of {secret.name}</h3>
        <p>
          <strong>Copy it now.</strong> Relay shows it only once. Whoever has it can use the token.
        </p>
        <p>
          <Copyable value={secret.value} name="the secret" />
        </p>
        <p>
          <button
            type="button"
            onClick={() => {
              setSecret(undefined);
            }}
          >
            I have stored it
          </button>
        </p>
      </div>
    );
  }
  return (
    <form
      className="panel"
      onSubmit={(event) => {
        event.preventDefault();
        void create();
      }}
    >
      <h3>Create a token</h3>
      <div className="fields">
        <Labelled label="Name" hint="For example the program that will use it.">
          {(ids) => (
            <input
              {...ids}
              required
              pattern=".*\S.*"
              title="At least one letter or digit"
              maxLength={100}
              autoComplete="off"
              value={name}
              onChange={({ target }) => {
                setName(target.value);
              }}
            />
          )}
        </Labelled>
        <NumberField
          label="Days until it expires"
          required
          min={1}
          max={365}
          value={days}
          onChange={setDays}
        />
      </div>
      <fieldset>
        <legend>It may</legend>
        <div className="choices">
          {scopes.map(({ scope, words }) => (
            <label key={scope}>
              <input
                type="checkbox"
                checked={chosen.includes(scope)}
                onChange={({ target }) => {
                  setChosen((current) =>
                    target.checked
                      ? [...current, scope]
                      : current.filter((other) => other !== scope),
                  );
                }}
              />
              {words}
            </label>
          ))}
        </div>
      </fieldset>
      <p>
        <button type="submit" disabled={busy || chosen.length === 0}>
          Create the token
        </button>{' '}
        {chosen.length === 0 && <span className="muted">Choose what it may do first.</span>}
      </p>
      <div role="status">{message}</div>
    </form>
  );
}
