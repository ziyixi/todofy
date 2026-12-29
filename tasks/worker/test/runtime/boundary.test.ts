import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { BUILD_HEADER, UNKNOWN_ROUTE } from '../../../shared/build.ts';
import { startHarness } from './harness.ts';

const commit = 'a'.repeat(40);
const build = 'c'.repeat(40);

/** The harness's synthetic Access issuer: its certs, and tokens it signs for the owner unless `claims` say otherwise. */
async function syntheticAccess() {
  const pair = (await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const key = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as { kty: string; n: string; e: string };
  const encode = (bytes: Uint8Array) =>
    btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replaceAll('=', '');
  const segment = (value: unknown) => encode(new TextEncoder().encode(JSON.stringify(value)));
  return {
    jwks: { keys: [{ kty: key.kty, n: key.n, e: key.e, kid: 'synthetic-key', alg: 'RS256', use: 'sig' }] },
    async token(claims: Record<string, unknown> = {}): Promise<string> {
      const now = Math.floor(Date.now() / 1000);
      const signed = `${segment({ alg: 'RS256', kid: 'synthetic-key', typ: 'JWT' })}.${segment({
        iss: 'https://synthetic.cloudflareaccess.com',
        aud: ['b'.repeat(64)],
        email: 'owner@example.test',
        sub: 'synthetic-owner',
        iat: now - 1,
        nbf: now - 1,
        exp: now + 3600,
        ...claims,
      })}`;
      const signature = await crypto.subtle.sign(
        'RSASSA-PKCS1-v1_5',
        pair.privateKey,
        new TextEncoder().encode(signed),
      );
      return `${signed}.${encode(new Uint8Array(signature))}`;
    },
  };
}

test("with Access on, only the owner's token reaches the API, and a write must come from the public origin", async () => {
  const access = await syntheticAccess();
  const harness = await startHarness({ bypass: false, jwks: access.jwks });
  try {
    const owner = await access.token();
    const now = Math.floor(Date.now() / 1000);
    const strangers = {
      'another account': await access.token({ email: 'someone-else@example.test' }),
      'another application': await access.token({ aud: ['c'.repeat(64)] }),
      'an expired login': await access.token({ iat: now - 7200, nbf: now - 7200, exp: now - 3600 }),
    };
    const read = (token?: string) =>
      harness.fetch('/api/tasks/v1/catalog', token ? { headers: { 'cf-access-jwt-assertion': token } } : undefined);
    expect((await read()).status).toBe(401);
    for (const [who, token] of Object.entries(strangers)) expect((await read(token)).status, who).toBe(401);
    expect((await read(owner)).status).toBe(200);

    const tasks = async () => (await harness.db.prepare('SELECT count(*) AS n FROM tasks').first<{ n: number }>())?.n;
    const send = (path: string, token: string, headers: Record<string, string>, body: unknown) =>
      harness.fetch(path, {
        method: 'POST',
        headers: { 'cf-access-jwt-assertion': token, 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
    const write = (token: string, headers: Record<string, string>) =>
      send(`/api/tasks/v1/tasks?request_id=${randomUUID()}`, token, headers, { title: 'Synthetic Access task' });
    const publicOrigin = { origin: 'https://tasks.example.test', 'x-csrf-token': '1' };
    const loopback = { origin: harness.url.origin, 'x-csrf-token': '1' };
    // Only the local dev bypass admits the request's own origin; with Access on, a write needs the public host's page
    // and the custom header, and a stranger's token writes nothing even from there.
    expect((await write(owner, loopback)).status).toBe(403);
    expect((await write(owner, { origin: publicOrigin.origin })).status).toBe(403);
    expect((await write(strangers['another account'], publicOrigin)).status).toBe(401);
    expect(await tasks()).toBe(0);
    const created = await write(owner, publicOrigin);
    expect(created.status, await created.clone().text()).toBe(200);
    expect(await tasks()).toBe(1);
    // The Mail proxy checks the same before anything crosses to Todofy (unbound here, so past the checks it is 503).
    const deleteMail = (token: string, headers: Record<string, string>) =>
      send('/api/mail/v1/mailItems:deleteSummaries', token, headers, { event_ids: ['evt-synthetic'] });
    expect((await deleteMail(owner, loopback)).status).toBe(403);
    expect((await deleteMail(strangers['another account'], publicOrigin)).status).toBe(401);
    expect((await deleteMail(owner, publicOrigin)).status).toBe(503);
  } finally {
    await harness.dispose();
  }
});

test("the Mac app's service token works only while Tasks lists it", async () => {
  const access = await syntheticAccess();
  // Access sets a service token's common_name to its client ID and sub to "", with no email.
  const machine = (clientId: string) => access.token({ email: undefined, sub: '', common_name: clientId });
  const listed = await startHarness({
    bypass: false,
    jwks: access.jwks,
    serviceTokens: 'synthetic-mac.access',
    agentTokens: 'synthetic-agent.access',
  });
  const unlisted = await startHarness({ bypass: false, jwks: access.jwks });
  try {
    const read = (harness: typeof listed, token: string) =>
      harness.fetch('/api/tasks/v1/catalog', { headers: { 'cf-access-jwt-assertion': token } });
    expect((await read(listed, await machine('synthetic-mac.access'))).status).toBe(200);
    expect((await read(listed, await machine('another-token.access'))).status).toBe(401);
    expect((await read(unlisted, await machine('synthetic-mac.access'))).status).toBe(401);
    // A write from the app carries the public origin and the custom header, as the web page's do.
    const write = async (method: string, path: string, clientId: string, body: object) =>
      listed.fetch(path, {
        method,
        headers: {
          'cf-access-jwt-assertion': await machine(clientId),
          'content-type': 'application/json',
          origin: 'https://tasks.example.test',
          'x-csrf-token': '1',
        },
        body: JSON.stringify(body),
      });
    for (const client of ['synthetic-mac.access', 'synthetic-agent.access']) {
      const path = `/api/tasks/v1/tasks?request_id=${randomUUID()}`;
      const created = await write('POST', path, client, { title: 'Synthetic task' });
      expect(created.status, await created.clone().text()).toBe(200);
    }
    // Only the app itself reports which build it runs: for the owner's agent that is the owner's alone (EFFECT_PAGE_ONLY).
    const report = async (client: string) => {
      const answer = await write('PATCH', '/api/tasks/v1/macApp', client, {});
      return ((await answer.json()) as { error?: { details?: { reason?: string }[] } }).error?.details?.[0]?.reason;
    };
    expect(await report('synthetic-agent.access')).toBe('OWNER_ONLY');
    expect(await report('synthetic-mac.access')).not.toBe('OWNER_ONLY');
  } finally {
    await listed.dispose();
    await unlisted.dispose();
  }
});

test('every owner answer names the Worker build, an unknown route says so, and nothing anonymous shows it', async () => {
  // A release sets both: the answer is the code tree the web bundle is stamped with, never the commit.
  const owner = await startHarness({ build: commit, tree: build });
  const anonymous = await startHarness({ build: commit, tree: build, bypass: false });
  const earlier = await startHarness({ build });
  try {
    // Tasks' own API, Todofy's proxied Mail API (here unconnected) and the page.
    for (const path of ['/api/tasks/v1/catalog', '/api/plus/v1/mailItems', '/'])
      expect((await owner.fetch(path)).headers.get(BUILD_HEADER), path).toBe(build);
    const unknown = await owner.fetch('/api/tasks/v1/retiredMethod');
    const body = (await unknown.json()) as { error: { message: string } };
    expect([unknown.status, unknown.headers.get(BUILD_HEADER), body.error.message]).toEqual([
      404,
      build,
      UNKNOWN_ROUTE,
    ]);
    const refused = await anonymous.fetch('/api/tasks/v1/catalog');
    expect([refused.status, refused.headers.get(BUILD_HEADER)]).toEqual([401, null]);
    // A release from before BUILD_TREE still names its build by the commit.
    expect((await earlier.fetch('/api/tasks/v1/catalog')).headers.get(BUILD_HEADER)).toBe(build);
  } finally {
    await owner.dispose();
    await anonymous.dispose();
    await earlier.dispose();
  }
});

test('Home sees database readiness without activity warnings or a public machine route', async () => {
  const harness = await startHarness();
  try {
    const client = await harness.mf.getWorker('tasks-ops');
    const response = await client.fetch('https://tasks-ops.internal/');
    const status = (await response.json()) as {
      app: string;
      health: string;
      capabilities: string[];
      signals: unknown[];
      counters: Record<string, number>;
    };
    expect(status.app).toBe('tasks');
    expect(status.health).toBe('ok');
    expect(status.signals).toEqual([]);
    expect(status.capabilities).toEqual(['op_catalog']);
    expect(status.counters.database_ready).toBe(1);
    // Without the backup bucket there is no backup at all: backup_now is refused, and the refusal is recorded.
    const input = {
      run_id: 'op-2026-11-28-0000a001',
      op: 'backup_now',
      target: null,
      until: null,
      reason: 'backup_stale',
      via: 'agent',
    };
    const refused = await client.fetch('https://tasks-ops.internal/runOp', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    expect(await refused.json()).toMatchObject({ state: 'refused', code: 'backup_unconfigured' });
    const read = await client.fetch(`https://tasks-ops.internal/getOpRun?run_id=${input.run_id}`);
    expect(await read.json()).toMatchObject({ run_id: input.run_id, state: 'refused', code: 'backup_unconfigured' });
    expect((await harness.fetch('/api/tasks/ops')).status).toBe(404);
    await harness.db.prepare('DROP TABLE changes').run();
    const failed = (await (await client.fetch('https://tasks-ops.internal/')).json()) as {
      health: string;
      signals: { code: string }[];
    };
    expect(failed.health).toBe('down');
    expect(failed.signals[0]?.code).toBe('status_unavailable');
  } finally {
    await harness.dispose();
  }
});
