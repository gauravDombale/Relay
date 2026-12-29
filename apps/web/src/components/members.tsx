'use client';

import { useCallback, useState, type SubmitEvent } from 'react';
import { answer, ApiError, api, withoutBody } from '../api/client.ts';
import type { paths } from '../api/schema.d.ts';
import { isUuid } from '../lib/ids.ts';
import { canManage, isRole, roles, roleWords, type Role } from '../lib/roles.ts';
import { ConfirmButton } from './dialog.tsx';
import { Labelled } from './fields.tsx';
import { Notice } from './notice.tsx';
import { useSession } from './session.tsx';
import { Time } from './time.tsx';
import { useAction, useGo } from './use-action.ts';
import { useLoaded } from './use-loaded.ts';
import { useSend } from './use-send.ts';

type Member =
  paths['/api/v1/tenants/{tenantId}/members']['get']['responses']['200']['content']['application/json']['items'][number];

const path = '/api/v1/tenants/{tenantId}/members/{userId}';
const tryAgain = 'Relay did not confirm this. You can safely try again.';

const nameOf = ({ displayName, email, userId }: Member): string => displayName ?? email ?? userId;

function RoleField({ initial }: { readonly initial: Role }) {
  const [role, setRole] = useState(initial);
  return (
    <Labelled label="Role" hint={`${roleWords[role]}.`}>
      {(ids) => (
        <select
          {...ids}
          name="role"
          value={role}
          onChange={({ target }) => {
            if (isRole(target.value)) setRole(target.value);
          }}
        >
          {roles.map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
      )}
    </Labelled>
  );
}

export function Members({ tenantId }: { readonly tenantId: string }) {
  const load = useCallback(
    async (signal: AbortSignal) => {
      const params = { path: { tenantId } };
      const request = api.GET('/api/v1/tenants/{tenantId}/members', { params, signal });
      return (await answer(request)).data.items;
    },
    [tenantId],
  );
  const { data: members, error, reload } = useLoaded(load);
  return (
    <section aria-labelledby="members">
      <h2 id="members">Members</h2>
      <Notice error={error} stale={members !== undefined} />
      {members === undefined && error === undefined && <p className="muted">Loading</p>}
      {members !== undefined && (
        <>
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>Person</th>
                  <th>Role</th>
                  <th>Member since</th>
                  <th>Change</th>
                </tr>
              </thead>
              <tbody>
                {members.map((member) => (
                  <MemberRow
                    key={member.userId}
                    tenantId={tenantId}
                    member={member}
                    reload={reload}
                  />
                ))}
              </tbody>
            </table>
          </div>
          <AddMember tenantId={tenantId} members={members} reload={reload} />
        </>
      )}
    </section>
  );
}

function MemberRow(props: {
  readonly tenantId: string;
  readonly member: Member;
  readonly reload: () => void;
}) {
  const { tenantId, member, reload } = props;
  const { userId, email, displayName, role, createdAt } = member;
  const self = useSession().user?.id === userId;
  const send = useSend();
  const { go } = useGo();
  const name = nameOf(member);
  const params = { path: { tenantId, userId } };
  return (
    <tr>
      <td>
        {name} {self && <strong>(you)</strong>}
        {email !== null && displayName !== null && <div className="muted">{email}</div>}
        <div className="muted code">{userId}</div>
      </td>
      <td>{role}</td>
      <td>
        <Time at={createdAt} />
      </td>
      <td>
        <div className="actions">
          <ConfirmButton
            label="Change role"
            name={`Change role of ${name}`}
            title={`Change the role of ${name}?`}
            confirm="Change the role"
            unconfirmed={tryAgain}
            onSettled={reload}
            act={async (form) => {
              const next = form.get('role');
              if (!isRole(next)) return;
              await send((options) =>
                withoutBody(api.PUT(path, { ...options, params, body: { role: next } })),
              );
              if (self && !canManage(next)) go('/');
            }}
          >
            {self && <p>This is you. As anything but an owner, you cannot change it back.</p>}
            <RoleField initial={isRole(role) ? role : 'viewer'} />
          </ConfirmButton>
          <ConfirmButton
            label="Remove"
            name={`Remove ${name}`}
            title={self ? 'Leave this workspace?' : `Remove ${name}?`}
            confirm={self ? 'Leave the workspace' : 'Remove the member'}
            unconfirmed={tryAgain}
            onSettled={reload}
            act={async () => {
              await send((options) => withoutBody(api.DELETE(path, { ...options, params })));
              if (self) go('/');
            }}
          >
            <p>
              {self ? 'You lose' : 'This person loses'} all access to this workspace. API tokens
              keep working until somebody revokes them.
            </p>
          </ConfirmButton>
        </div>
      </td>
    </tr>
  );
}

function AddMember(props: {
  readonly tenantId: string;
  readonly members: readonly Member[];
  readonly reload: () => void;
}) {
  const { tenantId, members, reload } = props;
  const send = useSend();
  const { busy, message, run } = useAction();
  const [note, setNote] = useState<string>();
  const add = async (userId: string, role: Role, form: HTMLFormElement) => {
    setNote(undefined);
    if (!isUuid(userId)) {
      setNote('This is not a user ID. People find theirs on the page with their workspaces.');
      return;
    }
    // The API would change the role of somebody who is a member already.
    const known = members.find((member) => member.userId === userId);
    if (known !== undefined) {
      setNote(`${nameOf(known)} is a member already. Change the role in the list.`);
      return;
    }
    const done = await run(async () => {
      try {
        await send((options) =>
          withoutBody(
            api.PUT(path, { ...options, params: { path: { tenantId, userId } }, body: { role } }),
          ),
        );
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) {
          setNote('Nobody with this ID has signed in to Relay yet.');
        }
        throw error;
      }
    }, tryAgain);
    if (done) form.reset();
    reload();
  };
  return (
    <form
      className="panel"
      onSubmit={(event: SubmitEvent<HTMLFormElement>) => {
        event.preventDefault();
        const form = event.currentTarget;
        const data = new FormData(form);
        const userId = data.get('userId');
        const role = data.get('role');
        if (typeof userId !== 'string' || !isRole(role)) return;
        void add(userId.trim().toLowerCase(), role, form);
      }}
    >
      <h3>Add a member</h3>
      <div className="fields">
        <Labelled
          label="User ID"
          hint="Each person finds their own ID on the page with their workspaces."
        >
          {(ids) => <input {...ids} name="userId" className="code" required autoComplete="off" />}
        </Labelled>
        <RoleField initial="viewer" />
      </div>
      <p>
        <button type="submit" disabled={busy}>
          Add
        </button>
      </p>
      <div role="status">{note ?? message}</div>
    </form>
  );
}
