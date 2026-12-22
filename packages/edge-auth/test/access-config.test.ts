import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAccessVerifier, type AccessPolicy, type AccessResult, type AccessVerifier } from '../src/index.ts';
import {
  AUDIENCE,
  CERTS_URL,
  certsEndpoint,
  get,
  ISSUER,
  MAIL_HERO_ALIAS,
  MAIL_HERO_OWNER,
  mailHeroPolicy,
  mintJwt,
  NOW,
  publicJwk,
  rsaPair,
  TODOFY_OWNER,
  todofyPolicy,
  withToken,
  type CertsFetch,
} from './helpers.ts';

// The configuration checks and the dev bypass, split from access.test.ts to keep each file a readable size.

let issuerKey: CryptoKeyPair;
let jwks: unknown[];
let certs: CertsFetch;
let verifier: AccessVerifier;

beforeAll(async () => {
  issuerKey = await rsaPair();
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW * 1000);
  jwks = [await publicJwk(issuerKey, 'key-1')];
  certs = certsEndpoint(() => jwks);
  verifier = createAccessVerifier({ fetch: certs });
});

afterEach(() => {
  vi.useRealTimers();
});

const OK_MH = { ok: true, owner: MAIL_HERO_OWNER, bypassed: false } as const;
const OK_TF = { ok: true, owner: TODOFY_OWNER, bypassed: false } as const;
/** A refusal with this failure, whatever its detail. */
const failure = (name: string): unknown => expect.objectContaining({ ok: false, failure: name });

/** A token for the given app's owner, signed by the issuer's key with kid key-1. */
async function jwt(email: string, claims: Record<string, unknown> = {}): Promise<string> {
  return mintJwt({ key: issuerKey, header: {}, claims: { email, ...claims } });
}

const mh = async (token: string, policy: AccessPolicy = mailHeroPolicy()): Promise<AccessResult> =>
  verifier.verify(withToken(token), policy);
const tf = async (token: string, policy: AccessPolicy = todofyPolicy()): Promise<AccessResult> =>
  verifier.verify(withToken(token), policy);

describe('configuration (fail closed)', () => {
  const broken: [string, Partial<AccessPolicy>][] = [
    ['no issuer', { issuer: undefined }],
    ['empty issuer', { issuer: ' ' }],
    ['plain http issuer', { issuer: 'http://team-name.cloudflareaccess.com' }],
    ['other domain', { issuer: 'https://team.cloudflareaccess.com.evil.example' }],
    ['uppercase issuer', { issuer: 'https://Team-Name.cloudflareaccess.com' }],
    ['issuer with a path', { issuer: `${ISSUER}/x` }],
    ['issuer with a port', { issuer: `${ISSUER}:443` }],
    ['loopback issuer without the flag', { issuer: 'http://127.0.0.1:9000' }],
    ['no audience', { audience: undefined }],
    ['blank audience', { audience: '  ' }],
    ['no owner', { owner: undefined }],
    ['blank owner', { owner: ' ' }],
    ['owner not an email', { owner: 'owner' }],
    ['owner with a space', { owner: 'own er@example.com' }],
    ['owner without a dot in the domain', { owner: 'owner@example' }],
    ['nine aliases', { aliases: Array.from({ length: 9 }, (_, i) => `a${String(i)}@example.com`).join(',') }],
    ['aliases longer than 2048 characters', { aliases: `${'a'.repeat(2038)}@example.com` }],
    ['alias not an email', { aliases: 'a@example.com, not-an-email' }],
    ['non-ASCII owner', { owner: '\u212Aate@example.com' }],
    ['non-ASCII owner domain', { owner: 'owner@ex\u00e4mple.com' }],
    ['owner with a control character', { owner: 'own\u0001er@example.com' }],
    ['non-ASCII alias', { aliases: 'a@example.com, \u212Aim@example.net' }],
    ['bad emailMatch', { emailMatch: 'loose' as never }],
    ['negative nbf leeway', { nbfLeewaySeconds: -1 }],
    ['fractional nbf leeway', { nbfLeewaySeconds: 1.5 }],
    ['nbf leeway above 300 s', { nbfLeewaySeconds: 301 }],
    ['NaN nbf leeway', { nbfLeewaySeconds: Number.NaN }],
    ['negative TTL', { jwks: { ttlMs: -1 } }],
    ['TTL above a day', { jwks: { ttlMs: 86_400_001 } }],
    ['cooldown above a day', { jwks: { refreshCooldownMs: 86_400_001 } }],
    ['infinite cooldown', { jwks: { refreshCooldownMs: Number.POSITIVE_INFINITY } }],
    ['bad token source', { tokenSource: { emptyHeader: 'x' as never, cookie: 'first' } }],
    ['no token source', { tokenSource: undefined as never }],
  ];

  for (const [name, change] of broken) {
    it(`answers not_configured for ${name}, before reading the token`, async () => {
      expect(await verifier.verify(get('https://mail.example.org/'), mailHeroPolicy(change))).toEqual(
        failure('not_configured'),
      );
      expect(certs).not.toHaveBeenCalled();
    });
  }

  it('trims values, strips every trailing slash from the issuer and measures aliases after trimming', async () => {
    const policy = mailHeroPolicy({
      issuer: `  ${ISSUER}///  `,
      audience: ` ${AUDIENCE} `,
      owner: ` ${MAIL_HERO_OWNER}\n`,
      aliases: `  ${' '.repeat(3000)}${MAIL_HERO_ALIAS}${' '.repeat(3000)} `,
    });
    expect(await mh(await jwt(MAIL_HERO_OWNER), policy)).toEqual(OK_MH);
    expect(await mh(await jwt(MAIL_HERO_ALIAS), policy)).toEqual(OK_MH);
    expect(certs.mock.calls[0]?.[0]).toBe(CERTS_URL);
  });

  it('allows exactly eight aliases and 2048 characters, and drops empty entries', async () => {
    const eight = Array.from({ length: 8 }, (_, i) => `a${String(i)}@example.com`).join(',');
    expect(await mh(await jwt('a7@example.com'), mailHeroPolicy({ aliases: `,,${eight},, ,` }))).toEqual(OK_MH);
    const long = `${'a'.repeat(2048 - '@example.com'.length)}@example.com`;
    expect(long.length).toBe(2048);
    expect(await mh(await jwt(long), mailHeroPolicy({ aliases: long }))).toEqual(OK_MH);
    expect(await mh(await jwt(MAIL_HERO_OWNER), mailHeroPolicy({ aliases: undefined }))).toEqual(OK_MH);
    expect(await mh(await jwt(MAIL_HERO_OWNER), mailHeroPolicy({ aliases: '' }))).toEqual(OK_MH);
  });

  it('accepts a loopback issuer only when the app allows it', async () => {
    const loopback = 'http://127.0.0.1:9000';
    const allowed = todofyPolicy({ issuer: loopback }, { localDev: true, loopback: true });
    expect(await tf(await jwt(TODOFY_OWNER, { iss: loopback }), allowed)).toEqual(OK_TF);
    expect(certs).toHaveBeenLastCalledWith(`${loopback}/cdn-cgi/access/certs`, expect.anything());
    expect(
      await tf(await jwt(TODOFY_OWNER, { iss: loopback }), todofyPolicy({ issuer: loopback }, { localDev: true })),
    ).toEqual(failure('not_configured'));
    for (const issuer of [
      'http://localhost:9000',
      'http://127.0.0.1',
      'http://127.0.0.1:123456',
      'https://127.0.0.1:9000',
      'http://127.0.0.2:9000',
    ]) {
      expect(await tf(await jwt(TODOFY_OWNER, { iss: issuer }), { ...allowed, issuer }), issuer).toEqual(
        failure('not_configured'),
      );
    }
    // The Cloudflare issuer still works when the loopback issuer is allowed.
    expect(await tf(await jwt(TODOFY_OWNER), { ...allowed, issuer: ISSUER })).toEqual(OK_TF);
  });

  it('never throws, even for a nonsensical policy', async () => {
    expect(await verifier.verify(get('https://x.example/'), null as never)).toEqual(failure('not_configured'));
    expect(await verifier.verify(get('https://x.example/'), { ...mailHeroPolicy(), issuer: 7 as never })).toEqual(
      failure('not_configured'),
    );
  });
});

describe('dev bypass', () => {
  const enabled = (): AccessPolicy => mailHeroPolicy({}, { DEV_AUTH_BYPASS: 'true' });

  it('bypasses Mail Hero only for http: on localhost, 127.0.0.1 or [::1] without cf-ray', async () => {
    for (const url of [
      'http://localhost:8787/api/v1/overview',
      'http://127.0.0.1:8787/',
      'http://[::1]:8787/',
      'http://localhost/',
    ]) {
      expect(await verifier.verify(get(url), enabled()), url).toEqual({
        ok: true,
        owner: 'local-development',
        bypassed: true,
      });
    }
    // Even with no Access configuration at all.
    const bare = { ...enabled(), issuer: undefined, audience: undefined, owner: undefined };
    expect(await verifier.verify(get('http://127.0.0.1:8787/'), bare)).toEqual({
      ok: true,
      owner: 'local-development',
      bypassed: true,
    });
    expect(certs).not.toHaveBeenCalled();
  });

  it('refuses Mail Hero’s flag anywhere else, before checking the configuration', async () => {
    const refused = [
      get('http://localhost:8787/', { 'cf-ray': '8f1c2d3e4f5a6b7c-SJC' }),
      get('http://127.0.0.1/', { 'CF-Ray': 'x' }),
      get('https://localhost/'),
      get('https://mail.example.org/'),
      get('http://mail.example.org/'),
      get('http://localhost.evil.example/'),
      get('http://127.0.0.1.nip.io/'),
      get('http://app.localhost/'),
      get('http://0.0.0.0/'),
      get('http://[::2]/'),
    ];
    for (const request of refused) {
      expect(await verifier.verify(request, { ...enabled(), issuer: undefined }), request.url).toEqual(
        failure('dev_bypass_refused'),
      );
    }
  });

  it('bypasses Todofy only for a *.localhost host without cf-ray, and otherwise verifies normally', async () => {
    const policy = todofyPolicy({}, { localDev: true, bypass: true });
    for (const url of ['https://todofy.localhost/', 'http://todofy.localhost:8787/api/v1/overview']) {
      expect(await verifier.verify(get(url), policy), url).toEqual({ ok: true, owner: TODOFY_OWNER, bypassed: true });
    }
    const through = [
      get('https://todofy.localhost/', { 'cf-ray': '8f1c2d3e4f5a6b7c-SJC' }),
      get('https://todofy.example.com/'),
      get('http://localhost/'),
      get('http://127.0.0.1/'),
      get('https://evil-localhost/'),
      get('https://todofy.localhost.evil.example/'),
    ];
    for (const request of through)
      expect(await verifier.verify(request, policy), request.url).toEqual(failure('missing_token'));
    const token = await jwt(TODOFY_OWNER);
    expect(
      await verifier.verify(get('https://todofy.example.com/', { 'cf-access-jwt-assertion': token }), policy),
    ).toEqual(OK_TF);
    // Under 'verify', an edge request with the flag set still needs a valid configuration.
    expect(
      await verifier.verify(get('https://todofy.localhost/', { 'cf-ray': 'x' }), { ...policy, audience: undefined }),
    ).toEqual(failure('not_configured'));
  });

  it('keeps the package invariant whatever host rule the app picks', async () => {
    for (const hosts of ['loopback-http', 'dot-localhost'] as const) {
      const policy = mailHeroPolicy({ devBypass: { enabled: true, hosts, principal: 'dev', whenNotLocal: 'verify' } });
      for (const url of ['https://mail.example.org/', 'http://mail.example.org/', 'https://127.0.0.1.example/']) {
        expect(await verifier.verify(get(url), policy), `${hosts} ${url}`).toEqual(failure('missing_token'));
      }
    }
    const unknown = mailHeroPolicy({
      devBypass: { enabled: true, hosts: 'anything' as never, principal: 'dev', whenNotLocal: 'refuse' },
    });
    expect(await verifier.verify(get('http://localhost/'), unknown)).toEqual(failure('dev_bypass_refused'));
  });

  it('never bypasses when the app’s flag is off', async () => {
    expect(await verifier.verify(get('http://localhost:8787/'), mailHeroPolicy())).toEqual(failure('missing_token'));
    expect(await verifier.verify(get('https://todofy.localhost/'), todofyPolicy({}, { localDev: true }))).toEqual(
      failure('missing_token'),
    );
  });

  it('refuses a principal that is not a string', async () => {
    const policy = mailHeroPolicy({
      devBypass: { enabled: true, hosts: 'loopback-http', principal: undefined as never, whenNotLocal: 'refuse' },
    });
    expect(await verifier.verify(get('http://localhost/'), policy)).toEqual(failure('not_configured'));
  });
});
