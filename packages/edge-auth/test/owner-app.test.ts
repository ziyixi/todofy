import { describe, expect, it } from 'vitest';
import { CSRF_HEADER, CSRF_TOKEN, createOwnerAppAuth, ownerAppOrigins, ownerAppPolicy } from '../src/index.ts';

const settings = {
  ACCESS_ISSUER: 'https://team.example.test',
  ACCESS_AUDIENCE: 'aud',
  ACCESS_OWNER: ' Owner@Example.Test ',
  ACCESS_OWNER_ALIASES: undefined,
  DEV_AUTH_BYPASS: 'true',
  PUBLIC_HOST: 'app.example.test',
};
type Settings = typeof settings;

describe('the owner-app preset', () => {
  it('holds the dashboard parameters of SPEC §5.4', () => {
    const policy = ownerAppPolicy({ ...settings, DEV_AUTH_BYPASS: undefined });
    expect(policy).toMatchObject({
      issuer: settings.ACCESS_ISSUER,
      audience: 'aud',
      emailMatch: 'case-insensitive',
      nbfLeewaySeconds: 60,
      tokenSource: { emptyHeader: 'use-cookie', cookie: 'last' },
      jwks: { ttlMs: 600_000, refreshCooldownMs: 60_000 },
      devBypass: { enabled: false, hosts: 'loopback-http', principal: 'owner@example.test', whenNotLocal: 'refuse' },
    });
  });
  it('allows the public host, and the request origin only when bypassed', () => {
    const url = new URL('http://127.0.0.1:8787/api');
    expect(ownerAppOrigins('app.example.test', url, false)).toEqual(['https://app.example.test']);
    expect(ownerAppOrigins('app.example.test', url, true)).toEqual([
      'https://app.example.test',
      'http://127.0.0.1:8787',
    ]);
    expect(ownerAppOrigins(null, url, false)).toEqual([]);
  });
  it('authenticates through the loopback bypass and checks a mutation', async () => {
    const auth = createOwnerAppAuth<Settings>((env) => env.PUBLIC_HOST);
    const local = new Request('http://127.0.0.1:8787/api/v1/items', {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:8787', [CSRF_HEADER]: CSRF_TOKEN, 'Content-Type': 'application/json' },
      body: '{}',
    });
    const owner = await auth.authenticate(local, settings);
    expect(owner).toEqual({ ok: true, owner: 'owner@example.test', bypassed: true });
    expect(await auth.checkCsrf(local, settings, true)).toBe('ok');
    expect(await auth.checkCsrf(local, settings, false)).toBe('failed');
    const remote = new Request('https://app.example.test/api', { headers: { 'cf-ray': 'x' } });
    expect(await auth.authenticate(remote, settings)).toMatchObject({ ok: false, failure: 'dev_bypass_refused' });
  });
});
