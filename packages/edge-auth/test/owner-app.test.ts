import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CSRF_HEADER,
  CSRF_TOKEN,
  createOwnerAppAuth,
  ownerAppOrigins,
  ownerAppPolicy,
  type OwnerAuthentication,
} from '../src/index.ts';
import {
  AUDIENCE,
  certsEndpoint,
  get,
  ISSUER,
  mintJwt,
  NOW,
  publicJwk,
  rsaPair,
  withToken,
  type CertsFetch,
} from './helpers.ts';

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
    expect(ownerAppPolicy({ ...settings, DEV_AUTH_BYPASS: 'false' }).devBypass?.enabled).toBe(false);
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

// The apps that use the preset (the dashboard, links, watch, Tasks, Mailsort, Recall) get exactly these answers.
describe('the owner-app preset with real Access tokens', () => {
  const deployed = {
    ACCESS_ISSUER: ` ${ISSUER}/ `,
    ACCESS_AUDIENCE: AUDIENCE,
    ACCESS_OWNER: ' Owner@Example.com ',
    ACCESS_OWNER_ALIASES: 'Owner.Alias@Example.net',
    ACCESS_AGENT_TOKENS: undefined as string | undefined,
    DEV_AUTH_BYPASS: undefined as string | undefined,
    PUBLIC_HOST: 'app.example.test',
  };
  type Deployed = typeof deployed;
  const url = 'https://app.example.test/api/v1/items';
  let issuerKey: CryptoKeyPair;
  let foreignKey: CryptoKeyPair;
  let certs: CertsFetch;
  let auth: ReturnType<typeof createOwnerAppAuth<Deployed>>;

  beforeAll(async () => {
    [issuerKey, foreignKey] = await Promise.all([rsaPair(), rsaPair()]);
  });
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW * 1000);
    const jwks = [await publicJwk(issuerKey, 'key-1')];
    certs = certsEndpoint(() => jwks);
    // The preset's verifier looks globalThis.fetch up at call time.
    vi.stubGlobal('fetch', certs);
    auth = createOwnerAppAuth<Deployed>((env) => env.PUBLIC_HOST);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const token = (claims: Record<string, unknown> = {}, key = issuerKey) =>
    mintJwt({ key, claims: { email: 'owner@example.com', ...claims } });
  const outcome = (result: OwnerAuthentication): string =>
    result.ok ? `ok/${result.owner}/${String(result.bypassed)}` : `${result.failure}/${result.detail ?? '-'}`;
  const check = async (request: Request, env: Deployed = deployed) => outcome(await auth.authenticate(request, env));

  it('returns the canonical owner for the owner, an alias and either letter case, from the header or the last cookie', async () => {
    const owner = 'ok/owner@example.com/false';
    expect(await check(withToken(await token(), url))).toBe(owner);
    expect(await check(withToken(await token({ email: 'OWNER@EXAMPLE.COM' }), url))).toBe(owner);
    expect(await check(withToken(await token({ email: 'owner.alias@example.net' }), url))).toBe(owner);
    const stale = await token({ exp: NOW });
    const current = await token();
    const cookies = (first: string, last: string) => `CF_Authorization=${first}; CF_Authorization=${last}`;
    expect(await check(get(url, { 'cf-access-jwt-assertion': '', cookie: cookies(stale, current) }))).toBe(owner);
    expect(await check(get(url, { cookie: cookies(current, stale) }))).toBe('invalid_token/expired');
  });

  it("refuses every token that is not the owner's, current and for this application, naming the check", async () => {
    const refused: [Request, string][] = [
      [get(url), 'missing_token/no_token'],
      [withToken('', url), 'missing_token/no_token'],
      [withToken('not.a.token', url), 'invalid_token/malformed'],
      [withToken(await token({}, foreignKey), url), 'invalid_token/signature'],
      [withToken(await token({ iss: 'https://other-team.cloudflareaccess.com' }), url), 'invalid_token/issuer'],
      [withToken(await token({ aud: ['another-application'] }), url), 'invalid_token/audience'],
      [withToken(await token({ exp: NOW }), url), 'invalid_token/expired'],
      [withToken(await token({ nbf: NOW + 61 }), url), 'invalid_token/not_yet_valid'],
      [withToken(await token({ iat: NOW + 60 }), url), 'invalid_token/not_yet_valid'],
      [withToken(await token({ email: 'someone@example.com' }), url), 'invalid_token/not_owner'],
      // Without ACCESS_AGENT_TOKENS a machine's token is no owner.
      [withToken(await token({ email: undefined, common_name: 'synthetic.access' }), url), 'invalid_token/not_owner'],
    ];
    for (const [request, expected] of refused) expect(await check(request), expected).toBe(expected);
    // Within the 60 s leeway the owner's token is current.
    expect(await check(withToken(await token({ nbf: NOW + 60 }), url))).toBe('ok/owner@example.com/false');
  });

  it("lets the owner's agent in by its listed client ID, and no other program", async () => {
    const listed = { ...deployed, ACCESS_AGENT_TOKENS: 'agent.access, spare.access' };
    const program = (common_name: string, claims: Record<string, unknown> = {}) =>
      token({ email: undefined, sub: '', common_name, ...claims });
    expect(await check(withToken(await program('agent.access'), url), listed)).toBe('ok/owner@example.com/false');
    expect(await check(withToken(await program('spare.access'), url), listed)).toBe('ok/owner@example.com/false');
    for (const refused of [
      await program('other.access'),
      await program(''),
      await program('agent.access', { email: 'someone@example.com', sub: 'synthetic-user' }),
    ])
      expect(await check(withToken(refused, url), listed)).toBe('invalid_token/not_owner');
    expect(await check(withToken(await token(), url), listed)).toBe('ok/owner@example.com/false');
    // Without an owner the agent does not become the only one let in: the login is not configured, and says so.
    const ownerless = { ...listed, ACCESS_OWNER: ' ', ACCESS_OWNER_ALIASES: '' };
    expect(await check(withToken(await program('agent.access'), url), ownerless)).toBe('not_configured/-');
    expect(auth.problems(ownerless)).toEqual(['access_owner']);
  });

  it('fails closed without its settings, and an enabled bypass never stands in for a token outside loopback', async () => {
    const owner = await token();
    expect(await check(withToken(owner, url), { ...deployed, ACCESS_AUDIENCE: ' ' })).toBe('not_configured/-');
    expect(await check(withToken(owner, url), { ...deployed, ACCESS_OWNER: '' })).toBe('not_configured/-');
    expect(await check(withToken(owner, url), { ...deployed, ACCESS_ISSUER: 'https://team.example.test' })).toBe(
      'not_configured/-',
    );
    const bypass = { ...deployed, DEV_AUTH_BYPASS: 'true' };
    for (const request of [
      withToken(owner, url),
      withToken(owner, 'http://127.0.0.1:8787/api/v1/items', { 'cf-ray': 'synthetic-ray' }),
      get('http://app.example.test/api/v1/items'),
    ])
      expect(await check(request, bypass), request.url).toBe('dev_bypass_refused/-');
    expect(await check(get('http://localhost:8787/api/v1/items'), bypass)).toBe('ok/owner@example.com/true');
    expect(certs).not.toHaveBeenCalled();
  });

  it('names the settings that keep every owner request from being verified, with no network', async () => {
    expect(auth.problems(deployed)).toEqual([]);
    expect(await check(get(url))).toBe('missing_token/no_token');
    const changes: [Partial<typeof deployed>, string[]][] = [
      [{ ACCESS_ISSUER: 'https://team.example.test' }, ['access_issuer']],
      [{ ACCESS_AUDIENCE: '' }, ['access_audience']],
      [{ ACCESS_OWNER: ' ' }, ['access_owner']],
      [{ ACCESS_OWNER_ALIASES: 'not an address' }, ['access_owner_aliases']],
      [{ ACCESS_AGENT_TOKENS: 'not a token' }, ['access_agent_tokens']],
      [{ DEV_AUTH_BYPASS: 'true' }, ['dev_auth_bypass']],
      [{ ACCESS_ISSUER: '', ACCESS_AUDIENCE: '' }, ['access_issuer', 'access_audience']],
    ];
    for (const [change, problems] of changes) {
      const settings = { ...deployed, ...change };
      expect(auth.problems(settings)).toEqual(problems);
      // Exactly the settings that refuse a request before its token is read.
      expect(await check(get(url), settings)).toBe(
        problems.includes('dev_auth_bypass') ? 'dev_bypass_refused/-' : 'not_configured/-',
      );
    }
    expect(certs).not.toHaveBeenCalled();
  });

  it('keeps the keys ten minutes and asks again for an unknown key once a minute at most', async () => {
    const owner = 'ok/owner@example.com/false';
    expect(await check(withToken(await token(), url))).toBe(owner);
    expect(await check(withToken(await token(), url))).toBe(owner);
    expect(certs).toHaveBeenCalledTimes(1);
    expect(certs.mock.calls[0]?.[0]).toBe(`${ISSUER}/cdn-cgi/access/certs`);
    const unknown = await mintJwt({ key: issuerKey, header: { kid: 'key-9' }, claims: { email: 'owner@example.com' } });
    expect(await check(withToken(unknown, url))).toBe('invalid_token/unknown_key');
    expect(certs).toHaveBeenCalledTimes(1);
    vi.setSystemTime((NOW + 60) * 1000);
    expect(await check(withToken(unknown, url))).toBe('invalid_token/unknown_key');
    expect(certs).toHaveBeenCalledTimes(2);
    vi.setSystemTime((NOW + 660) * 1000);
    expect(await check(withToken(await token(), url))).toBe(owner);
    expect(certs).toHaveBeenCalledTimes(3);
  });

  it("checks a mutation's exact public Origin, custom header and JSON type before its body, which stays unread", async () => {
    const mutation = (headers: Record<string, string>) =>
      new Request(url, { method: 'POST', headers, body: '{malformed synthetic body' });
    const good = { Origin: 'https://app.example.test', [CSRF_HEADER]: CSRF_TOKEN, 'Content-Type': 'application/json' };
    const accepted = mutation(good);
    expect(await auth.checkCsrf(accepted, deployed, false)).toBe('ok');
    expect(accepted.bodyUsed).toBe(false);
    for (const headers of [
      { ...good, Origin: 'https://APP.example.test' },
      { ...good, Origin: 'http://app.example.test' },
      { ...good, Origin: 'https://app.example.test.other.example' },
      { ...good, Origin: 'null' },
      { [CSRF_HEADER]: CSRF_TOKEN, 'Content-Type': 'application/json' },
      { Origin: good.Origin, 'Content-Type': 'application/json' },
      { ...good, 'Content-Type': 'text/plain' },
    ]) {
      const refused = mutation(headers);
      expect(await auth.checkCsrf(refused, deployed, false), JSON.stringify(headers)).toBe('failed');
      expect(refused.bodyUsed).toBe(false);
    }
    // An app without a public host takes no Origin at all outside the bypass.
    const noHost = createOwnerAppAuth<Deployed>(() => null);
    expect(await noHost.checkCsrf(mutation(good), deployed, false)).toBe('failed');
  });
});
