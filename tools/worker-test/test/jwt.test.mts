// node --test tools/worker-test/test/*.test.mts. The synthetic Access issuer: its JWKS verifies what it signs, with the
// header and claims a test asks for.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { accessClaims, testIssuer } from '../jwt.mts';

const decoder = new TextDecoder();

function decode(segment: string): Uint8Array {
  return Uint8Array.from(atob(segment.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0));
}

test('the JWKS verifies a token the issuer signs, under its key id', async () => {
  const issuer = await testIssuer('synthetic-kid-2');
  const [jwk] = issuer.jwks.keys;
  assert.ok(jwk);
  assert.deepEqual(
    { kty: jwk.kty, kid: jwk.kid, alg: jwk.alg, use: jwk.use },
    { kty: 'RSA', kid: 'synthetic-kid-2', alg: 'RS256', use: 'sig' },
  );
  const token = await issuer.sign({ sub: 'synthetic' }, { typ: 'at+jwt' });
  const [header = '', payload = '', signature = ''] = token.split('.');
  assert.doesNotMatch(token, /[+/=]/);
  assert.deepEqual(JSON.parse(decoder.decode(decode(header))), { alg: 'RS256', kid: 'synthetic-kid-2', typ: 'at+jwt' });
  assert.deepEqual(JSON.parse(decoder.decode(decode(payload))), { sub: 'synthetic' });
  const key = await crypto.subtle.importKey(
    'jwk',
    { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: jwk.alg },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const signed = new TextEncoder().encode(`${header}.${payload}`);
  assert.ok(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, decode(signature), signed));
  const other = await testIssuer();
  const forged = (await other.sign({ sub: 'synthetic' })).split('.')[2] ?? '';
  assert.equal(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, decode(forged), signed), false);
});

test('Access claims last an hour from ten seconds ago, for one audience', () => {
  assert.deepEqual(accessClaims('https://synthetic.cloudflareaccess.com', 'aud', 'owner@example.com', 1000), {
    iss: 'https://synthetic.cloudflareaccess.com',
    aud: ['aud'],
    sub: 'synthetic-user-id',
    email: 'owner@example.com',
    iat: 990,
    nbf: 990,
    exp: 4600,
  });
  const now = Math.floor(Date.now() / 1000);
  const claims = accessClaims('i', 'a', 'e');
  assert.ok(Math.abs((claims.exp as number) - 3600 - now) <= 1);
});
