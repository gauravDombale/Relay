import { AccessService, handlerCatalog, WorkflowService } from '@relay/application';
import type { IdentityStore, TenantStores } from '@relay/application';
import { createLogger } from '@relay/telemetry';
import { buildServer } from './server.ts';

const unavailable = (): Promise<never> =>
  Promise.reject(new Error('This server only describes the API'));

/** Builds the OpenAPI document from the real routes, without a database. */
export async function describeApi(): Promise<object> {
  const stores: TenantStores = { inTenant: unavailable };
  const identities: IdentityStore = {
    login: unavailable,
    findSession: unavailable,
    revokeSession: unavailable,
    findToken: unavailable,
    tenantsOf: unavailable,
    createTenant: unavailable,
  };
  const app = await buildServer({
    logger: createLogger({ service: 'api', level: 'error' }),
    probe: unavailable,
    api: {
      identities,
      access: new AccessService(stores),
      workflows: new WorkflowService(stores, handlerCatalog),
      publicOrigin: 'https://relay.example.com',
      signIn: undefined,
    },
  });
  await app.ready();
  const document = app.swagger();
  await app.close();
  return document;
}
