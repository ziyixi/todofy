import test from 'node:test';
import assert from 'node:assert/strict';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { fetchHandler } from '../src/owner.ts';
import { reasonOf } from './owner-api.mjs';
import { environment, session } from './native-env.mjs';

test('native API defaults are archive with the storage-v1 retention, maintenance blocks mutations only', async () => {
  const env = environment(),
    api = await session(env);
  const initial = await api('GET', '/settings');
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.data, {
    name: 'settings',
    receive_address: 'hero@in.example.org',
    mode: 'archive',
    raw_retention_days: 7,
    content_retention_days: 30,
    ledger_retention_days: 180,
    resolved_retention_days: 60,
    lifecycle_policy_version: 1,
    logical_limit_bytes: 5368709120,
    etag: '1',
  });
  assert.equal(initial.response.headers.get('Cache-Control'), 'no-store');
  env.MAINTENANCE_MODE = 'true';
  const refused = await api('PATCH', '/settings?update_mask=mode', { etag: '1', mode: 'archive' });
  assert.equal(refused.status, 503);
  assert.equal(reasonOf(refused.data), 'MAINTENANCE');
  assert.equal((await api('GET', '/settings')).status, 200);
  const overview = await api('GET', '/overview');
  assert.ok(overview.data.warnings.some((item) => item.includes('维护模式')));
});

// The login's rules are packages/edge-auth's tests. Test tokens are signed with jose (an independent implementation) and
// verified against certs the test serves, as Access publishes them.
const ACCESS_KID = 'synthetic-kid';
async function accessKeys() {
  const keys = await generateKeyPair('RS256', { extractable: true });
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: ACCESS_KID, alg: 'RS256', use: 'sig' };
  return { privateKey: keys.privateKey, jwk };
}
function accessToken(env, privateKey, claims = {}, header = { alg: 'RS256', kid: ACCESS_KID }) {
  let jwt = new SignJWT({ email: env.ACCESS_OWNER, ...claims })
    .setProtectedHeader(header)
    .setIssuer(env.ACCESS_ISSUER)
    .setAudience(env.ACCESS_AUDIENCE)
    .setExpirationTime('10m');
  if (!('iat' in claims)) jwt = jwt.setIssuedAt();
  if (!('sub' in claims)) jwt = jwt.setSubject('synthetic-user');
  return jwt.sign(privateKey);
}
// An opaque value a cached page may still hold from the previous signing protocol.
const LEGACY_CSRF = 'cached.synthetic.opaque-header';

test('a cached opaque header and a real Access login pass the front door', async (t) => {
  const env = environment();
  delete env.DEV_AUTH_BYPASS;
  env.PUBLIC_HOST = 'mail.example.org';
  env.ACCESS_ISSUER = 'https://golden.cloudflareaccess.com';
  const keys = await accessKeys(),
    certs = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    certs.push({ url, init });
    return Response.json({ keys: [keys.jwk] });
  });
  const jwt = await accessToken(env, keys.privateKey);
  const write = (header, origin = 'https://mail.example.org') =>
    fetchHandler(
      new Request('https://mail.example.org/api/v2/settings?update_mask=send_paused', {
        method: 'PATCH',
        body: JSON.stringify({ etag: '1', send_paused: true }),
        headers: {
          'Cf-Access-Jwt-Assertion': jwt,
          Origin: origin,
          'X-CSRF-Token': header,
          'Content-Type': 'application/json',
        },
      }),
      env,
    );
  const accepted = await write(LEGACY_CSRF);
  assert.equal(accepted.status, 200, await accepted.clone().text());
  assert.deepEqual(
    certs.map((call) => [call.url, call.init.redirect]),
    [['https://golden.cloudflareaccess.com/cdn-cgi/access/certs', 'manual']],
  );
  for (const origin of ['null', 'https://attacker.example', 'https://MAIL.example.org']) {
    assert.equal((await write('1', origin)).status, 403);
  }
  const rejected = await write('');
  assert.equal(rejected.status, 403);
  const status = (await rejected.json()).error;
  assert.deepEqual(
    [status.code, status.status, reasonOf({ error: status })],
    [403, 'PERMISSION_DENIED', 'CSRF_FAILED'],
  );
  assert.equal(
    status.details.find((detail) => detail['@type'].endsWith('LocalizedMessage')).message,
    '请求来源或格式无效，请刷新页面后重试',
  );
});

test('every answer carries the exact Mail Hero headers, including the sandboxed-HTML frame-src', async () => {
  const env = environment();
  env.ASSETS = {
    fetch: async () => new Response('x', { headers: { 'Cache-Control': 'public, max-age=60', 'X-Other': 'kept' } }),
  };
  const response = await fetchHandler(new Request('http://127.0.0.1:8787/'), env);
  assert.equal(await response.text(), 'x');
  assert.deepEqual(Object.fromEntries(response.headers), {
    'cache-control': 'no-store',
    'content-security-policy':
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src 'self' about:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    'content-type': 'text/plain;charset=UTF-8',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'x-other': 'kept',
  });
});

test('mutations require exact Origin, a custom header and JSON before settings writes', async () => {
  const env = environment(),
    api = await session(env);
  const write = (headers) =>
    api('PATCH', '/settings?update_mask=send_paused', { etag: '1', send_paused: true }, headers);
  assert.equal((await write({ Origin: 'https://attacker.example' })).status, 403);
  assert.equal((await write({ 'X-CSRF-Token': '' })).status, 403);
  assert.equal((await write({ 'Content-Type': 'text/plain' })).status, 403);
  // A refused request never reaches settings.
  assert.equal((await api('GET', '/settings')).data.etag, '1');
  assert.equal((await write()).status, 200);
});

test('internal database failure does not echo errors or credentials to a browser', async () => {
  const env = environment(),
    api = await session(env);
  env.DB.prepare = () => {
    throw new Error('postgres://secret-user:secret-password@private-host');
  };
  const response = await api('GET', '/settings');
  assert.equal(response.status, 503);
  assert.equal(reasonOf(response.data), 'UNAVAILABLE');
  assert.equal(JSON.stringify(response.data).includes('secret'), false);
  // A bug is INTERNAL: never answered as a dependency the client may retry.
  // An answer the wire profile refuses to write (an int32 out of range) stands for a bug in the mapping.
  env.DB.prepare = () => ({
    all: async () => ({
      results: [{ version: 1, mode: 'archive', lifecycle_policy_version: 2 ** 40, ledger_retention_days: 180 }],
      meta: {},
    }),
  });
  const bug = await api('GET', '/settings');
  assert.deepEqual([bug.status, reasonOf(bug.data)], [500, 'INTERNAL']);
  assert.equal(JSON.stringify(bug.data).includes('secret'), false);
});

test('maintenance rejects every browser mutation route and reports effective pause truthfully', async () => {
  const env = environment(),
    api = await session(env);
  env.MAINTENANCE_MODE = 'true';
  for (const [method, path] of [
    ['POST', '/endpoints'],
    ['PATCH', '/settings'],
    ['POST', `/messages/${crypto.randomUUID()}:clearContent`],
    ['POST', `/deliveries/${crypto.randomUUID()}:retry`],
    ['POST', `/endpoints/${crypto.randomUUID()}:test`],
    ['PATCH', `/messages/${crypto.randomUUID()}`],
  ]) {
    const refused = await api(method, path, {});
    assert.deepEqual([refused.status, reasonOf(refused.data)], [503, 'MAINTENANCE'], path);
  }
  const settings = await api('GET', '/settings');
  assert.equal(settings.data.send_paused, undefined);
  assert.equal(settings.data.effective_send_paused, true);
  assert.equal(settings.data.maintenance_mode, true);
  const overview = await api('GET', '/overview');
  assert.ok(overview.data.warnings.some((item) => item.includes('维护模式')));
  assert.equal(
    overview.data.warnings.some((item) => item.includes('收信继续')),
    false,
  );
});
