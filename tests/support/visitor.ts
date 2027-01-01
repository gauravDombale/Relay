import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { address, fetchStaging, folder } from '../../scripts/staging-client.mjs';

/** A visitor of staging, with cookies for each host, as in a browser. */
export class Visitor {
  readonly #jars = new Map<string, Map<string, string>>();
  csrfToken = '';

  async send(method: string, target: string, body?: unknown, more: Record<string, string> = {}) {
    const url = new URL(target, address.relay);
    const jar = this.#jars.get(url.host) ?? new Map<string, string>();
    this.#jars.set(url.host, jar);
    const form = body instanceof URLSearchParams;
    const answer = await fetchStaging(url.href, {
      method,
      headers: {
        cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; '),
        ...(this.csrfToken !== '' && { 'x-csrf-token': this.csrfToken }),
        ...(body !== undefined && {
          'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json',
        }),
        ...more,
      },
      ...(body !== undefined && { body: form ? body.toString() : JSON.stringify(body) }),
    });
    for (const cookie of answer.headers['set-cookie'] ?? []) {
      const [, name = '', value = ''] = /^([^=]+)=([^;]*)/.exec(cookie) ?? [];
      if (value === '') jar.delete(name);
      else jar.set(name, value);
    }
    return answer;
  }

  async json(method: string, path: string, body?: unknown, more?: Record<string, string>) {
    const answer = await this.send(method, `/api/v1${path}`, body, more);
    assert.ok(answer.status < 300, `${method} ${path}: ${answer.status} ${answer.text}`);
    return (answer.text === '' ? {} : JSON.parse(answer.text)) as Record<string, unknown>;
  }

  /** Signs in at the provider, and returns the cookie that Relay set. */
  async signIn(): Promise<string> {
    let begin = await this.send('GET', '/auth/login');
    if (begin.status === 429) {
      // An earlier run of these tests used up the limit of this minute.
      await delay(Number(begin.headers['retry-after']) * 1_000 + 500);
      begin = await this.send('GET', '/auth/login');
    }
    assert.equal(begin.status, 303, begin.text);
    const page = await this.send('GET', begin.headers.location ?? '');
    const action = /action="([^"]+)"/.exec(page.text)?.[1]?.replaceAll('&amp;', '&');
    assert.ok(action, `the provider showed no form: ${page.status} ${page.text.slice(0, 300)}`);
    assert.equal(new URL(action).origin, address.provider.origin);
    const password = await readFile(`${folder}/.secrets/keycloak_demo_password`, 'utf8');
    const form = new URLSearchParams({ username: 'demo', password });
    const accepted = await this.send('POST', action, form);
    assert.equal(accepted.status, 302, accepted.text.slice(0, 300));
    const callback = await this.send('GET', accepted.headers.location ?? '');
    assert.equal(callback.status, 303, callback.text);
    this.csrfToken = String((await this.json('GET', '/me'))['csrfToken']);
    return (callback.headers['set-cookie'] ?? []).join('\n');
  }
}
