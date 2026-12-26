import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ACCESS_MAX_TOKEN_CHARS,
  asciiLowerCase,
  createAccessVerifier,
  type AccessPolicy,
  type AccessResult,
  type AccessVerifier,
} from '../src/index.ts';
import {
  AUDIENCE,
  b64url,
  baseClaims,
  CERTS_URL,
  certsEndpoint,
  encodeJson,
  get,
  ISSUER,
  MAIL_HERO_ALIAS,
  MAIL_HERO_OWNER,
  mailHeroPolicy,
  mintJwt,
  NOW,
  publicJwk,
  rsaPair,
  signJwt,
  text,
  TODOFY_ALIAS,
  TODOFY_OWNER,
  todofyPolicy,
  withToken,
  type CertsFetch,
} from './helpers.ts';

let issuerKey: CryptoKeyPair;
let rotatedKey: CryptoKeyPair;
let foreignKey: CryptoKeyPair;
let smallKey: CryptoKeyPair;
let jwks: unknown[];
let certs: CertsFetch;
let verifier: AccessVerifier;

beforeAll(async () => {
  [issuerKey, rotatedKey, foreignKey, smallKey] = await Promise.all([rsaPair(), rsaPair(), rsaPair(), rsaPair(1024)]);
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
/** A refusal with this failure, whatever its detail (the 'failure details' block checks those). */
const failure = (name: string): unknown => expect.objectContaining({ ok: false, failure: name });

/** A token for the given app's owner, signed by the issuer's key with kid key-1. */
async function jwt(
  email: string,
  claims: Record<string, unknown> = {},
  header: Record<string, unknown> = {},
  key = issuerKey,
): Promise<string> {
  return mintJwt({ key, header, claims: { email, ...claims } });
}

const mh = async (token: string, policy: AccessPolicy = mailHeroPolicy()): Promise<AccessResult> =>
  verifier.verify(withToken(token), policy);
const tf = async (token: string, policy: AccessPolicy = todofyPolicy()): Promise<AccessResult> =>
  verifier.verify(withToken(token), policy);

describe('a valid Access token', () => {
  it('verifies under both apps’ policies and returns the canonical owner', async () => {
    expect(await mh(await jwt(MAIL_HERO_OWNER))).toEqual(OK_MH);
    expect(await tf(await jwt(TODOFY_OWNER))).toEqual(OK_TF);
    expect(certs).toHaveBeenCalledTimes(1); // one issuer, one cache
  });

  it('fetches <issuer>/cdn-cgi/access/certs as a string URL, without following redirects, with a timeout', async () => {
    await mh(await jwt(MAIL_HERO_OWNER));
    const [url, init] = certs.mock.calls[0] ?? [];
    expect(url).toBe(CERTS_URL);
    expect(init?.redirect).toBe('manual');
    expect(init?.method).toBe('GET');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('uses the configured certificate endpoint and requires its complete response', async () => {
    certs.mockResolvedValueOnce(Response.json({ keys: jwks }, { status: 206 }));
    const token = await jwt(MAIL_HERO_OWNER, { iss: 'https://another.example.test' });
    expect(await mh(token)).toEqual(failure('keys_unavailable'));
    expect(certs.mock.calls.map(([url]) => url)).toEqual([CERTS_URL]);
  });

  it('handles an unreadable request and a failed verification operation as refusals', async () => {
    const request = get('https://mail.example.org');
    Object.defineProperty(request, 'headers', {
      get() {
        throw new Error('unavailable');
      },
    });
    expect(await verifier.verify(request, mailHeroPolicy())).toEqual(failure('invalid_token'));
    const token = await jwt(MAIL_HERO_OWNER);
    const verify = vi.spyOn(crypto.subtle, 'verify').mockRejectedValueOnce(new Error('unavailable'));
    try {
      expect(await mh(token)).toEqual(failure('invalid_token'));
      expect(verify).toHaveBeenCalledOnce();
    } finally {
      verify.mockRestore();
    }
  });

  it('matches the audience and the owner claim exactly', async () => {
    expect(await mh(await jwt(MAIL_HERO_OWNER, { aud: AUDIENCE + '-other' }))).toEqual(failure('invalid_token'));
    expect(await mh(await jwt(' ' + MAIL_HERO_OWNER))).toEqual(failure('invalid_token'));
  });

  it('accepts aud as a string or as an array containing the audience', async () => {
    expect(await mh(await jwt(MAIL_HERO_OWNER, { aud: AUDIENCE }))).toEqual(OK_MH);
    expect(await mh(await jwt(MAIL_HERO_OWNER, { aud: ['other', AUDIENCE] }))).toEqual(OK_MH);
  });

  it('accepts a token without nbf and one with the Access claims it does not check', async () => {
    expect(await mh(await jwt(MAIL_HERO_OWNER, { nbf: undefined }))).toEqual(OK_MH);
    expect(
      await mh(
        await jwt(
          MAIL_HERO_OWNER,
          { type: 'app', identity_nonce: 'x', country: 'US', custom: { a: 1 } },
          { typ: 'JWT' },
        ),
      ),
    ).toEqual(OK_MH);
  });

  it('refuses a team-wide org token and accepts app or no type', async () => {
    expect(await mh(await jwt(MAIL_HERO_OWNER, { type: 'org' }))).toEqual(failure('invalid_token'));
    expect(await mh(await jwt(MAIL_HERO_OWNER, { type: 'app' }))).toEqual(OK_MH);
    expect(await mh(await jwt(MAIL_HERO_OWNER, { type: undefined }))).toEqual(OK_MH);
  });

  it('uses globalThis.fetch looked up at call time when no fetch is injected', async () => {
    const stub = certsEndpoint(() => jwks);
    const defaultVerifier = createAccessVerifier();
    vi.stubGlobal('fetch', stub);
    expect(await defaultVerifier.verify(withToken(await jwt(MAIL_HERO_OWNER)), mailHeroPolicy())).toEqual(OK_MH);
    expect(stub).toHaveBeenCalledWith(CERTS_URL, expect.anything());
  });
});

describe('audienceMatch', () => {
  const exact = (): AccessPolicy => mailHeroPolicy({ audienceMatch: 'exact' });

  it('defaults to member: an array containing the audience is accepted', async () => {
    expect(await mh(await jwt(MAIL_HERO_OWNER, { aud: ['other', AUDIENCE] }))).toEqual(OK_MH);
    expect(
      await mh(await jwt(MAIL_HERO_OWNER, { aud: ['other', AUDIENCE] }), mailHeroPolicy({ audienceMatch: 'member' })),
    ).toEqual(OK_MH);
  });

  it('exact accepts the audience as a string or the only array member', async () => {
    expect(await mh(await jwt(MAIL_HERO_OWNER, { aud: AUDIENCE }), exact())).toEqual(OK_MH);
    expect(await mh(await jwt(MAIL_HERO_OWNER, { aud: [AUDIENCE] }), exact())).toEqual(OK_MH);
  });

  it('exact refuses a token minted for several applications', async () => {
    expect(await mh(await jwt(MAIL_HERO_OWNER, { aud: ['other', AUDIENCE] }), exact())).toEqual(
      failure('invalid_token'),
    );
    expect(await mh(await jwt(MAIL_HERO_OWNER, { aud: [AUDIENCE, AUDIENCE] }), exact())).toEqual(
      failure('invalid_token'),
    );
    expect(await mh(await jwt(MAIL_HERO_OWNER, { aud: ['other'] }), exact())).toEqual(failure('invalid_token'));
  });

  it('an unknown audienceMatch fails closed', async () => {
    const policy = mailHeroPolicy({ audienceMatch: 'prefix' as unknown as 'exact' });
    expect(await mh(await jwt(MAIL_HERO_OWNER), policy)).toEqual(failure('not_configured'));
  });
});

describe('service tokens', () => {
  const SERVICE = 'f0e1d2c3b4a5.access';
  const service = async (claims: Record<string, unknown> = {}): Promise<string> =>
    mintJwt({ key: issuerKey, claims: { email: undefined, sub: '', common_name: SERVICE, type: 'app', ...claims } });
  const listing = (ids: string): AccessPolicy => mailHeroPolicy({ serviceTokens: ids });

  it('authenticates a listed service token as the owner and names it', async () => {
    expect(await mh(await service(), listing(`other.access, ${SERVICE}`))).toEqual({ ...OK_MH, serviceToken: SERVICE });
    expect(await mh(await service({ sub: undefined }), listing(SERVICE))).toEqual({ ...OK_MH, serviceToken: SERVICE });
  });

  it('refuses a service token when none are listed, or this one is not', async () => {
    expect(await mh(await service())).toEqual(failure('invalid_token'));
    expect(await mh(await service(), listing(''))).toEqual(failure('invalid_token'));
    expect(await mh(await service(), listing('other.access'))).toEqual(failure('invalid_token'));
    expect(await mh(await service({ common_name: undefined }), listing(SERVICE))).toEqual(failure('invalid_token'));
    expect(await mh(await service({ sub: 7 }), listing(SERVICE))).toEqual(failure('invalid_token'));
    for (const common_name of [SERVICE.slice(0, -1), SERVICE.toUpperCase()]) {
      expect(await mh(await service({ common_name }), listing(SERVICE))).toEqual(failure('invalid_token'));
    }
  });

  it('never lets a token with an email take the service path', async () => {
    expect(await mh(await service({ email: 'stranger@example.org' }), listing(SERVICE))).toEqual(
      failure('invalid_token'),
    );
    expect(await mh(await service({ email: null }), listing(SERVICE))).toEqual(failure('invalid_token'));
    // The owner's own token stays an owner token, without serviceToken.
    expect(await mh(await jwt(MAIL_HERO_OWNER, { common_name: SERVICE }), listing(SERVICE))).toEqual(OK_MH);
  });

  it('applies the issuer, audience and time claims to service tokens too', async () => {
    const policy = mailHeroPolicy({ serviceTokens: SERVICE, audienceMatch: 'exact' });
    expect(await mh(await service({ aud: ['other', AUDIENCE] }), policy)).toEqual(failure('invalid_token'));
    expect(await mh(await service({ exp: NOW - 1 }), listing(SERVICE))).toEqual(failure('invalid_token'));
    expect(await mh(await service({ iss: 'https://evil.cloudflareaccess.com' }), listing(SERVICE))).toEqual(
      failure('invalid_token'),
    );
  });

  it('a machine-only policy (no owner, no aliases) accepts only the listed service tokens', async () => {
    const machine = (extra: Partial<AccessPolicy> = {}): AccessPolicy =>
      mailHeroPolicy({ owner: undefined, aliases: undefined, serviceTokens: SERVICE, ...extra });
    expect(await mh(await service(), machine())).toEqual({
      ok: true,
      owner: '',
      bypassed: false,
      serviceToken: SERVICE,
    });
    expect(await mh(await jwt(MAIL_HERO_OWNER), machine())).toEqual(failure('invalid_token'));
    expect(await mh(await service({ common_name: 'other.access' }), machine())).toEqual(failure('invalid_token'));
    expect(await mh(await service({ exp: NOW - 1 }), machine())).toEqual(failure('invalid_token'));
    // Without a listed token, or with an alias but no owner, an empty owner is still a misconfiguration.
    expect(await mh(await service(), machine({ serviceTokens: '' }))).toEqual(failure('not_configured'));
    expect(await mh(await service(), machine({ aliases: MAIL_HERO_OWNER }))).toEqual(failure('not_configured'));
  });

  it('a malformed or oversized list fails closed', async () => {
    expect(await mh(await service(), listing('has space.access'))).toEqual(failure('not_configured'));
    expect(await mh(await service(), listing(Array.from({ length: 9 }, (_, i) => `t${i}.access`).join(',')))).toEqual(
      failure('not_configured'),
    );
    expect(await mh(await service(), listing('x'.repeat(129)))).toEqual(failure('not_configured'));
  });
});

describe('failure details', () => {
  const url = 'https://mail.example.org/api/v1/overview';
  const detail = async (request: Request, policy: AccessPolicy = todofyPolicy()): Promise<unknown> => {
    const result = await verifier.verify(request, policy);
    return result.ok ? 'ok' : `${result.failure}/${result.detail ?? '-'}`;
  };
  const token = async (
    claims: Record<string, unknown>,
    header: Record<string, unknown> = {},
    key = issuerKey,
  ): Promise<Request> => withToken(await jwt(TODOFY_OWNER, claims, header, key));

  it('names the check that refused a token', async () => {
    expect(await detail(get(url))).toBe('missing_token/no_token');
    expect(await detail(get(url, { cookie: 'CF_Authorization=' }))).toBe('missing_token/no_token');
    expect(await detail(withToken('a'.repeat(ACCESS_MAX_TOKEN_CHARS + 1)))).toBe('missing_token/oversize');
    expect(await detail(withToken('a.b.c'))).toBe('invalid_token/malformed');
    expect(await detail(await token({}, { alg: 'RS512' }))).toBe('invalid_token/malformed');
    expect(await detail(await token({}, { kid: 'key-9' }))).toBe('invalid_token/unknown_key');
    expect(await detail(await token({}, {}, foreignKey))).toBe('invalid_token/signature');
    expect(await detail(await token({ iss: 'https://evil.cloudflareaccess.com' }))).toBe('invalid_token/issuer');
    expect(await detail(await token({ aud: ['someone-else'] }))).toBe('invalid_token/audience');
    expect(await detail(await token({ exp: NOW }))).toBe('invalid_token/expired');
    expect(await detail(await token({ iat: NOW + 60 }))).toBe('invalid_token/not_yet_valid');
    expect(await detail(await token({ nbf: NOW + 61 }))).toBe('invalid_token/not_yet_valid');
    expect(await detail(await token({ exp: undefined }))).toBe('invalid_token/claims');
    expect(await detail(await token({ nbf: 'x' }))).toBe('invalid_token/claims');
    expect(await detail(await token({ sub: '' }))).toBe('invalid_token/claims');
    expect(await detail(await token({ type: 'org' }))).toBe('invalid_token/claims');
    expect(await detail(await token({ email: 'intruder@example.com' }))).toBe('invalid_token/not_owner');
    expect(await detail(await token({ email: undefined, common_name: 'svc.access' }))).toBe('invalid_token/not_owner');
  });

  it('checks the issuer, then the audience, then the times, then the owner', async () => {
    expect(
      await detail(
        await token({ iss: 'https://evil.cloudflareaccess.com', aud: ['x'], exp: NOW, email: 'x@example.com' }),
      ),
    ).toBe('invalid_token/issuer');
    expect(await detail(await token({ aud: ['x'], exp: NOW, email: 'x@example.com' }))).toBe('invalid_token/audience');
    expect(await detail(await token({ exp: NOW, email: 'x@example.com' }))).toBe('invalid_token/expired');
  });

  it('gives no detail for the other failures', async () => {
    expect(await verifier.verify(get(url), todofyPolicy({ audience: '' }))).toEqual({
      ok: false,
      failure: 'not_configured',
    });
    certs.mockImplementationOnce(() => Promise.resolve(new Response('nope', { status: 500 })));
    expect(await verifier.verify(await token({}), todofyPolicy())).toEqual({ ok: false, failure: 'keys_unavailable' });
  });
});

describe('claims', () => {
  const rejected: [string, Record<string, unknown>][] = [
    ['wrong issuer', { iss: 'https://evil.cloudflareaccess.com' }],
    ['issuer with a trailing slash', { iss: `${ISSUER}/` }],
    ['no issuer', { iss: undefined }],
    ['wrong audience (array)', { aud: ['someone-else'] }],
    ['wrong audience (string)', { aud: 'someone-else' }],
    ['empty audience array', { aud: [] }],
    ['numeric audience', { aud: 1 }],
    ['no audience', { aud: undefined }],
    ['audience as an object', { aud: { [AUDIENCE]: true } }],
    ['expired now', { exp: NOW }],
    ['expired long ago', { exp: NOW - 3600 }],
    ['no exp', { exp: undefined }],
    ['string exp', { exp: String(NOW + 600) }],
    ['null exp', { exp: null }],
    ['iat 60 s in the future', { iat: NOW + 60 }],
    ['iat far in the future', { iat: 4_102_444_800 }],
    ['no iat', { iat: undefined }],
    ['string iat', { iat: String(NOW) }],
    ['nbf in the future', { nbf: NOW + 3600 }],
    ['string nbf', { nbf: 'x' }],
    ['null nbf', { nbf: null }],
    ['no sub', { sub: undefined }],
    ['empty sub', { sub: '' }],
    ['numeric sub', { sub: 7 }],
    ['not the owner', { email: 'intruder@example.com' }],
    ['no email', { email: undefined }],
    ['numeric email', { email: 7 }],
    ['email array', { email: [MAIL_HERO_OWNER] }],
    ['owner with a suffix', { email: `${MAIL_HERO_OWNER}.evil` }],
    ['owner with whitespace', { email: ` ${MAIL_HERO_OWNER}` }],
  ];

  for (const [name, claims] of rejected) {
    it(`rejects ${name}`, async () => {
      expect(await mh(await jwt(MAIL_HERO_OWNER, claims))).toEqual(failure('invalid_token'));
    });
  }

  it('treats exp = now as expired and exp = now + 1 as valid', async () => {
    expect(await mh(await jwt(MAIL_HERO_OWNER, { exp: NOW }))).toEqual(failure('invalid_token'));
    expect(await mh(await jwt(MAIL_HERO_OWNER, { exp: NOW + 1 }))).toEqual(OK_MH);
  });

  it('accepts iat up to 59 s in the future (clock skew) and refuses 60 s', async () => {
    expect(await mh(await jwt(MAIL_HERO_OWNER, { iat: NOW + 59 }))).toEqual(OK_MH);
    expect(await mh(await jwt(MAIL_HERO_OWNER, { iat: NOW + 60 }))).toEqual(failure('invalid_token'));
    expect(await mh(await jwt(MAIL_HERO_OWNER, { iat: 0 }))).toEqual(OK_MH);
  });

  it('applies each app’s nbf leeway: 0 s for Mail Hero, 60 s for Todofy', async () => {
    expect(await mh(await jwt(MAIL_HERO_OWNER, { nbf: NOW }))).toEqual(OK_MH);
    expect(await mh(await jwt(MAIL_HERO_OWNER, { nbf: NOW + 1 }))).toEqual(failure('invalid_token'));
    expect(await tf(await jwt(TODOFY_OWNER, { nbf: NOW + 60 }))).toEqual(OK_TF);
    expect(await tf(await jwt(TODOFY_OWNER, { nbf: NOW + 61 }))).toEqual(failure('invalid_token'));
  });

  it('uses whole seconds for now (a fractional clock does not shift the edges)', async () => {
    vi.setSystemTime(NOW * 1000 + 999);
    expect(await mh(await jwt(MAIL_HERO_OWNER, { exp: NOW + 1 }))).toEqual(OK_MH);
    expect(await mh(await jwt(MAIL_HERO_OWNER, { nbf: NOW }))).toEqual(OK_MH);
    expect(await mh(await jwt(MAIL_HERO_OWNER, { exp: NOW }))).toEqual(failure('invalid_token'));
  });

  it('refuses non-finite numeric claims (1e999 parses as Infinity)', async () => {
    const raw = (fields: string): string =>
      `{"iss":"${ISSUER}","aud":["${AUDIENCE}"],"email":"${MAIL_HERO_OWNER}","sub":"owner-id",${fields}}`;
    const cases = [
      raw(`"iat":${String(NOW)},"exp":1e999`),
      raw(`"iat":-1e999,"exp":${String(NOW + 600)}`),
      raw(`"iat":${String(NOW)},"exp":${String(NOW + 600)},"nbf":-1e999`),
    ];
    for (const rawPayload of cases) {
      expect(await mh(await mintJwt({ key: issuerKey, rawPayload }))).toEqual(failure('invalid_token'));
    }
    // The same raw builder with finite values verifies, so only the non-finite value is refused.
    const valid = raw(`"iat":${String(NOW)},"exp":${String(NOW + 600)}`);
    expect(await mh(await mintJwt({ key: issuerKey, rawPayload: valid }))).toEqual(OK_MH);
  });
});

describe('owner and aliases', () => {
  it('maps an alias login to the canonical owner (Mail Hero, exact match)', async () => {
    expect(await mh(await jwt(MAIL_HERO_ALIAS))).toEqual(OK_MH);
    expect(await mh(await jwt('other@example.org'))).toEqual(OK_MH);
  });

  it('matches Mail Hero emails case-sensitively and keeps the owner as configured', async () => {
    expect(await mh(await jwt(MAIL_HERO_OWNER.toUpperCase()))).toEqual(failure('invalid_token'));
    expect(await mh(await jwt(`GITHUB-${MAIL_HERO_ALIAS.slice(7)}`))).toEqual(failure('invalid_token'));
    const mixed = mailHeroPolicy({ owner: ' Owner@Example.org ' });
    expect(await mh(await jwt('Owner@Example.org'), mixed)).toEqual({
      ok: true,
      owner: 'Owner@Example.org',
      bypassed: false,
    });
    expect(await mh(await jwt('owner@example.org'), mixed)).toEqual(failure('invalid_token'));
  });

  it('matches Todofy emails case-insensitively and returns the lowercased owner', async () => {
    expect(await tf(await jwt('OWNER@example.com'))).toEqual(OK_TF);
    expect(await tf(await jwt(TODOFY_ALIAS))).toEqual(OK_TF);
    expect(await tf(await jwt(TODOFY_ALIAS.toUpperCase()))).toEqual(OK_TF);
    expect(await tf(await jwt('Other.Login@Example.org'))).toEqual(OK_TF);
    expect(await tf(await jwt('intruder@example.com'))).toEqual(failure('invalid_token'));
  });

  it('never returns the alias itself', async () => {
    const result = await tf(await jwt(TODOFY_ALIAS));
    expect(result.ok && result.owner).toBe(TODOFY_OWNER);
  });

  // U+212A KELVIN SIGN: String.prototype.toLowerCase maps it to ASCII 'k' (in Node and workerd).
  const KELVIN = '\u212A';

  it('refuses a correctly signed non-ASCII email that Unicode lowercasing would fold onto the owner, in both modes', async () => {
    expect(`${KELVIN}ate@example.com`.toLowerCase()).toBe('kate@example.com'); // the premise
    const tfKate = todofyPolicy({ owner: 'kate@example.com', aliases: 'kim@example.net' });
    const mhKate = mailHeroPolicy({ owner: 'kate@example.com', aliases: 'kim@example.net' });
    for (const email of [`${KELVIN}ate@example.com`, `${KELVIN}im@example.net`, `kate@example.com${KELVIN}`]) {
      expect(await tf(await jwt(email), tfKate), email).toEqual(failure('invalid_token'));
      expect(await mh(await jwt(email), mhKate), email).toEqual(failure('invalid_token'));
    }
    // The ASCII spellings still work: case-insensitively for Todofy, exactly for Mail Hero.
    expect(await tf(await jwt('KATE@example.com'), tfKate)).toEqual({
      ok: true,
      owner: 'kate@example.com',
      bypassed: false,
    });
    expect(await tf(await jwt('Kim@Example.net'), tfKate)).toEqual({
      ok: true,
      owner: 'kate@example.com',
      bypassed: false,
    });
    expect(await mh(await jwt('kate@example.com'), mhKate)).toEqual({
      ok: true,
      owner: 'kate@example.com',
      bypassed: false,
    });
    expect(await mh(await jwt('KATE@example.com'), mhKate)).toEqual(failure('invalid_token'));
  });

  it('refuses any non-ASCII token email under both policies', async () => {
    for (const email of [
      'own\u00e9r@example.com',
      'owner@ex\u00e4mple.com',
      '\u0130nfo@example.com',
      'owner@example.com\u00a0',
    ]) {
      expect(await tf(await jwt(email), todofyPolicy({ aliases: 'x@example.net' })), email).toEqual(
        failure('invalid_token'),
      );
      expect(await mh(await jwt(email)), email).toEqual(failure('invalid_token'));
    }
  });

  it('lowercases ASCII letters only (asciiLowerCase)', () => {
    expect(asciiLowerCase('Owner.Name+Tag@Example.COM')).toBe('owner.name+tag@example.com');
    expect(asciiLowerCase(`${KELVIN}ATE`)).toBe(`${KELVIN}ate`);
    expect(asciiLowerCase('\u0130\u00c4\u00c9@[]^_`{')).toBe('\u0130\u00c4\u00c9@[]^_`{');
    expect(asciiLowerCase('')).toBe('');
  });
});

describe('header and algorithm', () => {
  it('refuses RS512, none, lowercase rs256, a missing alg and a non-string alg before fetching keys', async () => {
    for (const alg of ['RS512', 'none', 'rs256', undefined, ['RS256'], 'PS256', 'ES256']) {
      expect(await mh(await jwt(MAIL_HERO_OWNER, {}, { alg })), String(alg)).toEqual(failure('invalid_token'));
    }
    const unsigned = `${encodeJson({ alg: 'none', kid: 'key-1' })}.${encodeJson({ ...baseClaims(MAIL_HERO_OWNER) })}.`;
    expect(await mh(unsigned)).toEqual(failure('invalid_token'));
    expect(certs).not.toHaveBeenCalled();
  });

  it('refuses HS256 signed with the issuer’s public key as the HMAC secret (alg confusion)', async () => {
    const jwk = (await crypto.subtle.exportKey('jwk', issuerKey.publicKey)) as unknown as Record<string, unknown>;
    const spki = new Uint8Array((await crypto.subtle.exportKey('spki', issuerKey.publicKey)) as ArrayBuffer);
    const pem = `-----BEGIN PUBLIC KEY-----\n${btoa(String.fromCharCode(...spki)).replace(/.{64}/g, '$&\n')}\n-----END PUBLIC KEY-----\n`;
    const secrets: Uint8Array<ArrayBuffer>[] = [
      text(JSON.stringify(jwk)),
      text(JSON.stringify(jwks[0])),
      text(String(jwk.n)),
      new Uint8Array(spki),
      text(pem),
    ];
    for (const secret of secrets) {
      const hmac = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      for (const alg of ['HS256', 'RS256'] as const) {
        const input = `${encodeJson({ alg, kid: 'key-1', typ: 'JWT' })}.${encodeJson(baseClaims(MAIL_HERO_OWNER))}`;
        const forged = `${input}.${b64url(new Uint8Array(await crypto.subtle.sign('HMAC', hmac, text(input))))}`;
        const fetches = certs.mock.calls.length;
        expect(await mh(forged), alg).toEqual(failure('invalid_token'));
        // HS256 is refused before any key lookup; an RS256 header reaches RSA verification and fails there.
        if (alg === 'HS256') expect(certs.mock.calls.length).toBe(fetches);
      }
    }
  });

  it('requires a non-empty string kid (no single-key fallback)', async () => {
    for (const kid of [undefined, '', 7, null, ['key-1']]) {
      expect(await mh(await jwt(MAIL_HERO_OWNER, {}, { kid })), String(kid)).toEqual(failure('invalid_token'));
    }
    expect(certs).not.toHaveBeenCalled();
  });

  it('refuses any crit header, even an empty one or b64', async () => {
    for (const crit of [['b64'], [], ['exp'], 'b64']) {
      expect(await mh(await jwt(MAIL_HERO_OWNER, {}, { crit, b64: true }))).toEqual(failure('invalid_token'));
    }
  });

  it('never takes a key from the token header (jwk, jku, x5u, x5c are ignored)', async () => {
    const attackerJwk = await publicJwk(foreignKey, 'key-1');
    const forged = await jwt(
      MAIL_HERO_OWNER,
      {},
      { jwk: attackerJwk, jku: 'https://evil.example/certs', x5u: 'https://evil.example/cert', x5c: ['AAAA'] },
      foreignKey,
    );
    expect(await mh(forged)).toEqual(failure('invalid_token'));
    expect(certs).toHaveBeenCalledTimes(1);
    expect(certs.mock.calls[0]?.[0]).toBe(CERTS_URL);
  });

  it('refuses an unknown kid', async () => {
    expect(await mh(await jwt(MAIL_HERO_OWNER, {}, { kid: 'other' }))).toEqual(failure('invalid_token'));
  });
});

describe('signature', () => {
  it('refuses a token signed by another key under the issuer’s kid', async () => {
    expect(await mh(await jwt(MAIL_HERO_OWNER, {}, {}, foreignKey))).toEqual(failure('invalid_token'));
  });

  it('refuses tampered claims, a tampered header, an empty or truncated signature', async () => {
    const valid = await jwt(MAIL_HERO_OWNER);
    const [h = '', p = '', s = ''] = valid.split('.');
    const cases = {
      'tampered claims': `${h}.${encodeJson({ ...baseClaims(MAIL_HERO_OWNER), exp: NOW + 99_999 })}.${s}`,
      'swapped owner': `${h}.${encodeJson(baseClaims(MAIL_HERO_ALIAS))}.${s}`,
      'tampered header': `${encodeJson({ alg: 'RS256', kid: 'key-1' })}.${p}.${s}`,
      'empty signature': `${h}.${p}.`,
      'truncated signature': `${h}.${p}.${s.slice(0, -4)}`,
      'flipped signature': `${h}.${p}.${s.slice(0, 10)}${s[10] === 'A' ? 'B' : 'A'}${s.slice(11)}`,
    };
    for (const [name, token] of Object.entries(cases)) expect(await mh(token), name).toEqual(failure('invalid_token'));
  });
});

describe('malformed tokens', () => {
  it('refuses every malformed shape as invalid_token', async () => {
    const valid = await jwt(MAIL_HERO_OWNER);
    const [h = '', p = '', s = ''] = valid.split('.');
    const cases: Record<string, string> = {
      garbage: 'not-a-jwt',
      'one dot': 'a.b',
      'two parts': `${h}.${p}`,
      'four parts': `${valid}.x`,
      'five parts': `${valid}.x.y`,
      'bad base64 character': `${h.slice(0, 5)}*${h.slice(6)}.${p}.${s}`,
      'standard base64 alphabet': `${h}.${p}.${s.replace(/-/g, '+').replace(/_/g, '/')}+/`,
      'length 1 mod 4 segment': `AAAAA.${p}.${s}`,
      'three pad characters': `${h}===.${p}.${s}`,
      'empty header': `.${p}.${s}`,
      'empty payload': `${h}..${s}`,
      'dots only': '..',
      'header not JSON': `${b64url(text('not json'))}.${p}.${s}`,
      'header is an array': `${encodeJson(['RS256'])}.${p}.${s}`,
      'header is a string': `${encodeJson('RS256')}.${p}.${s}`,
      'header is null': `${encodeJson(null)}.${p}.${s}`,
      'payload is an array': `${h}.${encodeJson([MAIL_HERO_OWNER])}.${s}`,
      'payload is a number': `${h}.${encodeJson(1)}.${s}`,
      'invalid UTF-8 payload': `${h}.${b64url(new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]))}.${s}`,
      'whitespace inside': `${h} .${p}.${s}`,
    };
    for (const [name, token] of Object.entries(cases)) expect(await mh(token), name).toEqual(failure('invalid_token'));
  });

  it('refuses a validly signed token whose payload is not an object', async () => {
    const input = `${encodeJson({ alg: 'RS256', kid: 'key-1' })}.${encodeJson([baseClaims(MAIL_HERO_OWNER)])}`;
    expect(await mh(await signJwt(issuerKey, input))).toEqual(failure('invalid_token'));
  });

  it('refuses a validly signed payload that is not UTF-8', async () => {
    const input = `${encodeJson({ alg: 'RS256', kid: 'key-1' })}.${b64url(new Uint8Array([0x7b, 0x22, 0xc3, 0x28, 0x22, 0x3a, 0x31, 0x7d]))}`;
    expect(await mh(await signJwt(issuerKey, input))).toEqual(failure('invalid_token'));
  });

  it('refuses a signed, otherwise valid payload with invalid UTF-8 in a string (fatal decoding)', async () => {
    const claims = JSON.stringify({ ...baseClaims(MAIL_HERO_OWNER), name: 'MARK' });
    const [before = '', after = ''] = claims.split('MARK');
    const header = encodeJson({ alg: 'RS256', kid: 'key-1' });
    const broken = b64url(new Uint8Array([...text(before), 0xff, ...text(after)]));
    expect(await mh(await signJwt(issuerKey, `${header}.${broken}`))).toEqual(failure('invalid_token'));
    const clean = b64url(new Uint8Array([...text(before), 0x78, ...text(after)]));
    expect(await mh(await signJwt(issuerKey, `${header}.${clean}`))).toEqual(OK_MH);
  });

  it('accepts padded base64url segments when the signature covers them (Todofy’s decoder)', async () => {
    const header = encodeJson({ alg: 'RS256', kid: 'key-1', typ: 'JWT' });
    const claims = encodeJson(baseClaims(MAIL_HERO_OWNER));
    const pad = (segment: string): string => segment + '='.repeat((4 - (segment.length % 4)) % 4);
    expect(await mh(await signJwt(issuerKey, `${pad(header)}.${pad(claims)}`))).toEqual(OK_MH);
  });
});

describe('token source', () => {
  const url = 'https://mail.example.org/';

  it('reads the Cf-Access-Jwt-Assertion header, case-insensitively by name', async () => {
    const token = await jwt(MAIL_HERO_OWNER);
    expect(await verifier.verify(get(url, { 'Cf-Access-Jwt-Assertion': token }), mailHeroPolicy())).toEqual(OK_MH);
  });

  it('falls back to the CF_Authorization cookie when the header is absent', async () => {
    const token = await jwt(MAIL_HERO_OWNER);
    expect(
      await verifier.verify(get(url, { cookie: `theme=dark; CF_Authorization=${token}` }), mailHeroPolicy()),
    ).toEqual(OK_MH);
    const tfToken = await jwt(TODOFY_OWNER);
    expect(await verifier.verify(get(url, { cookie: `CF_Authorization=${tfToken}` }), todofyPolicy())).toEqual(OK_TF);
  });

  it('prefers the header over the cookie', async () => {
    const good = await jwt(MAIL_HERO_OWNER);
    expect(
      await verifier.verify(
        get(url, { 'cf-access-jwt-assertion': good, cookie: 'CF_Authorization=garbage' }),
        mailHeroPolicy(),
      ),
    ).toEqual(OK_MH);
    expect(
      await verifier.verify(
        get(url, { 'cf-access-jwt-assertion': 'garbage', cookie: `CF_Authorization=${good}` }),
        mailHeroPolicy(),
      ),
    ).toEqual(failure('invalid_token'));
  });

  it('treats an empty header as missing for Mail Hero and falls back to the cookie for Todofy', async () => {
    const mhToken = await jwt(MAIL_HERO_OWNER);
    const tfToken = await jwt(TODOFY_OWNER);
    expect(
      await verifier.verify(
        get(url, { 'cf-access-jwt-assertion': '', cookie: `CF_Authorization=${mhToken}` }),
        mailHeroPolicy(),
      ),
    ).toEqual(failure('missing_token'));
    expect(
      await verifier.verify(
        get(url, { 'cf-access-jwt-assertion': '', cookie: `CF_Authorization=${tfToken}` }),
        todofyPolicy(),
      ),
    ).toEqual(OK_TF);
  });

  it('uses the first CF_Authorization cookie for Mail Hero and the last for Todofy', async () => {
    const mhToken = await jwt(MAIL_HERO_OWNER);
    const tfToken = await jwt(TODOFY_OWNER);
    expect(
      await verifier.verify(
        get(url, { cookie: `CF_Authorization=${mhToken}; x=1; CF_Authorization=stale` }),
        mailHeroPolicy(),
      ),
    ).toEqual(OK_MH);
    expect(
      await verifier.verify(
        get(url, { cookie: `CF_Authorization=stale; x=1; CF_Authorization=${mhToken}` }),
        mailHeroPolicy(),
      ),
    ).toEqual(failure('invalid_token'));
    expect(
      await verifier.verify(
        get(url, { cookie: `CF_Authorization=stale; theme=dark; CF_Authorization=${tfToken}` }),
        todofyPolicy(),
      ),
    ).toEqual(OK_TF);
    expect(
      await verifier.verify(
        get(url, { cookie: `CF_Authorization=${tfToken}; CF_Authorization=stale` }),
        todofyPolicy(),
      ),
    ).toEqual(failure('invalid_token'));
  });

  it('matches the cookie name exactly', async () => {
    const token = await jwt(MAIL_HERO_OWNER);
    for (const cookie of [
      `cf_authorization=${token}`,
      `XCF_Authorization=${token}`,
      `CF_Authorization2=${token}`,
      `CF_Authorization`,
    ]) {
      expect(await verifier.verify(get(url, { cookie }), mailHeroPolicy()), cookie.slice(0, 20)).toEqual(
        failure('missing_token'),
      );
    }
  });

  it('reports a missing, empty or oversize token as missing_token without fetching keys', async () => {
    expect(await verifier.verify(get(url), mailHeroPolicy())).toEqual(failure('missing_token'));
    expect(await verifier.verify(get(url), todofyPolicy())).toEqual(failure('missing_token'));
    expect(await verifier.verify(get(url, { cookie: 'CF_Authorization=' }), mailHeroPolicy())).toEqual(
      failure('missing_token'),
    );
    expect(await verifier.verify(get(url, { 'cf-access-jwt-assertion': '' }), todofyPolicy())).toEqual(
      failure('missing_token'),
    );
    const oversize = 'a'.repeat(ACCESS_MAX_TOKEN_CHARS + 1);
    expect(await mh(oversize)).toEqual(failure('missing_token'));
    expect(await tf(oversize)).toEqual(failure('missing_token'));
    expect(await verifier.verify(get(url, { cookie: `CF_Authorization=${oversize}` }), todofyPolicy())).toEqual(
      failure('missing_token'),
    );
    expect(certs).not.toHaveBeenCalled();
  });

  it('parses a token of exactly 16,000 characters and refuses 16,001', async () => {
    const valid = await jwt(MAIL_HERO_OWNER);
    expect(ACCESS_MAX_TOKEN_CHARS).toBe(16_000);
    expect(await mh('a'.repeat(16_000))).toEqual(failure('invalid_token'));
    const padded = await jwt(MAIL_HERO_OWNER, { pad: 'x'.repeat(11_000) });
    expect(padded.length).toBeLessThanOrEqual(16_000);
    expect(padded.length).toBeGreaterThan(valid.length);
    expect(await mh(padded)).toEqual(OK_MH);
    const tooLong = await jwt(MAIL_HERO_OWNER, { pad: 'x'.repeat(12_000) });
    expect(tooLong.length).toBeGreaterThan(16_000);
    expect(await mh(tooLong)).toEqual(failure('missing_token'));
  });
});

/** The certs that hold the issuer's key, padded to `length` characters. */
async function paddedCerts(length: number): Promise<string> {
  const start = `{"keys":${JSON.stringify([await publicJwk(issuerKey, 'key-1')])},"pad":"`;
  return `${start}${'x'.repeat(length - start.length - 2)}"}`;
}

describe('certs endpoint failures', () => {
  const failures: [string, () => Promise<Response>][] = [
    ['500', () => Promise.resolve(new Response('nope', { status: 500 }))],
    ['404', () => Promise.resolve(new Response('{"keys":[]}', { status: 404 }))],
    [
      '302 redirect',
      () => Promise.resolve(new Response(null, { status: 302, headers: { location: 'https://evil.example/certs' } })),
    ],
    ['204', () => Promise.resolve(new Response(null, { status: 204 }))],
    ['200 not JSON', () => Promise.resolve(new Response('not json', { status: 200 }))],
    ['200 empty body', () => Promise.resolve(new Response('', { status: 200 }))],
    ['network error', () => Promise.reject(new TypeError('fetch failed'))],
    ['timeout', () => Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'))],
    ['a body of 1,000,001 characters', async () => new Response(await paddedCerts(1_000_001))],
  ];

  for (const [name, answer] of failures) {
    it(`reports keys_unavailable for ${name}`, async () => {
      certs.mockImplementationOnce(answer);
      expect(await mh(await jwt(MAIL_HERO_OWNER))).toEqual(failure('keys_unavailable'));
    });
  }

  it('reads certs of exactly 1,000,000 characters', async () => {
    certs.mockImplementationOnce(async () => new Response(await paddedCerts(1_000_000)));
    expect(await mh(await jwt(MAIL_HERO_OWNER))).toEqual(OK_MH);
  });

  it('reports keys_unavailable when fetch throws synchronously', async () => {
    const throwing = createAccessVerifier({
      fetch: () => {
        throw new Error('boom');
      },
    });
    expect(await throwing.verify(withToken(await jwt(MAIL_HERO_OWNER)), mailHeroPolicy())).toEqual(
      failure('keys_unavailable'),
    );
  });

  it('aborts the certs request after 5 seconds', async () => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    certs.mockImplementationOnce(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason as Error);
          });
        }),
    );
    const pending = mh(await jwt(MAIL_HERO_OWNER));
    await vi.waitFor(() => {
      expect(certs).toHaveBeenCalledTimes(1);
    });
    expect(timeout).toHaveBeenCalledWith(5000);
    controller.abort(new DOMException('The operation timed out.', 'TimeoutError'));
    expect(await pending).toEqual(failure('keys_unavailable'));
  });

  it('does not cache a failure: the next request fetches again', async () => {
    certs.mockImplementationOnce(() => Promise.resolve(new Response('nope', { status: 503 })));
    const token = await jwt(MAIL_HERO_OWNER);
    expect(await mh(token)).toEqual(failure('keys_unavailable'));
    expect(await mh(token)).toEqual(OK_MH);
    expect(certs).toHaveBeenCalledTimes(2);
  });

  it('treats a body without a keys array as an empty key set', async () => {
    for (const body of [{}, { keys: 'x' }, { keys: null }, [], 'keys', null]) {
      const local = createAccessVerifier({ fetch: () => Promise.resolve(Response.json(body)) });
      expect(await local.verify(withToken(await jwt(MAIL_HERO_OWNER)), mailHeroPolicy()), JSON.stringify(body)).toEqual(
        failure('invalid_token'),
      );
    }
  });
});

describe('key selection', () => {
  it('uses only the key whose kid matches', async () => {
    jwks = [
      await publicJwk(foreignKey, 'key-0'),
      await publicJwk(issuerKey, 'key-1'),
      await publicJwk(rotatedKey, 'key-2'),
    ];
    expect(await mh(await jwt(MAIL_HERO_OWNER))).toEqual(OK_MH);
    expect(await mh(await jwt(MAIL_HERO_OWNER, {}, { kid: 'key-2' }, rotatedKey))).toEqual(OK_MH);
    expect(await mh(await jwt(MAIL_HERO_OWNER, {}, { kid: 'key-0' }))).toEqual(failure('invalid_token'));
  });

  it('imports a key without alg, use or key_ops, and one whose key_ops include verify', async () => {
    const { alg: _alg, use: _use, key_ops: _ops, ext: _ext, ...bare } = await publicJwk(issuerKey, 'key-1');
    jwks = [bare];
    expect(await mh(await jwt(MAIL_HERO_OWNER))).toEqual(OK_MH);
    jwks = [await publicJwk(issuerKey, 'key-1', { key_ops: ['verify', 'encrypt'] })];
    expect(
      await createAccessVerifier({ fetch: certs }).verify(withToken(await jwt(MAIL_HERO_OWNER)), mailHeroPolicy()),
    ).toEqual(OK_MH);
  });

  const filtered: [string, Record<string, unknown>][] = [
    ['use: enc', { use: 'enc' }],
    ['alg: RS512', { alg: 'RS512' }],
    ['alg: HS256', { alg: 'HS256' }],
    ['key_ops: [sign]', { key_ops: ['sign'] }],
    ['key_ops not an array', { key_ops: 'verify' }],
    ['kty: EC', { kty: 'EC' }],
    ['kty: oct', { kty: 'oct', k: 'AAAA' }],
    ['numeric n', { n: 5 }],
    ['numeric e', { e: 65537 }],
    ['broken n', { n: 'AA' }],
  ];
  for (const [name, change] of filtered) {
    it(`drops a JWK with ${name}`, async () => {
      jwks = [await publicJwk(issuerKey, 'key-1', change), await publicJwk(rotatedKey, 'key-2')];
      expect(await mh(await jwt(MAIL_HERO_OWNER))).toEqual(failure('invalid_token'));
      expect(await mh(await jwt(MAIL_HERO_OWNER, {}, { kid: 'key-2' }, rotatedKey))).toEqual(OK_MH);
    });
  }

  it('drops a JWK without a kid or with an empty kid', async () => {
    const { kid: _kid, ...noKid } = await publicJwk(issuerKey, 'key-1');
    jwks = [noKid, await publicJwk(issuerKey, '')];
    expect(await mh(await jwt(MAIL_HERO_OWNER))).toEqual(failure('invalid_token'));
  });

  it('refuses RSA keys smaller than 2048 bits', async () => {
    jwks = [await publicJwk(smallKey, 'key-1')];
    expect(await mh(await jwt(MAIL_HERO_OWNER, {}, {}, smallKey))).toEqual(failure('invalid_token'));
  });

  it('drops a kid listed twice, even when both entries are the same key', async () => {
    const entry = await publicJwk(issuerKey, 'key-1');
    for (const pair of [
      [entry, entry],
      [await publicJwk(foreignKey, 'key-1'), entry],
      [entry, { kty: 'EC', kid: 'key-1' }],
    ]) {
      jwks = [...pair, await publicJwk(rotatedKey, 'key-2')];
      const local = createAccessVerifier({ fetch: certs });
      expect(await local.verify(withToken(await jwt(MAIL_HERO_OWNER)), mailHeroPolicy())).toEqual(
        failure('invalid_token'),
      );
      expect(
        await local.verify(withToken(await jwt(MAIL_HERO_OWNER, {}, { kid: 'key-2' }, rotatedKey)), mailHeroPolicy()),
      ).toEqual(OK_MH);
    }
  });

  it('skips non-object members and keeps the valid keys next to them', async () => {
    jwks = [null, 'key', 7, ['x'], await publicJwk(issuerKey, 'key-1')];
    expect(await mh(await jwt(MAIL_HERO_OWNER))).toEqual(OK_MH);
  });

  it('considers only the first 16 members of the certs', async () => {
    const filler = await Promise.all(
      Array.from({ length: 16 }, (_, i) => publicJwk(rotatedKey, `filler-${String(i)}`)),
    );
    jwks = [...filler, await publicJwk(issuerKey, 'key-1')];
    expect(await mh(await jwt(MAIL_HERO_OWNER))).toEqual(failure('invalid_token'));
  });
});

describe('key cache', () => {
  it('refetches for an unknown kid at most once per cooldown and keeps the old key (Todofy timings)', async () => {
    const policy = todofyPolicy({ jwks: { ttlMs: 3_600_000, refreshCooldownMs: 2000 } });
    for (let i = 0; i < 3; i++) expect(await tf(await jwt(TODOFY_OWNER), policy)).toEqual(OK_TF);
    expect(certs).toHaveBeenCalledTimes(1);

    jwks = [await publicJwk(rotatedKey, 'rotated-key'), ...jwks];
    const rotated = await jwt(TODOFY_OWNER, {}, { kid: 'rotated-key' }, rotatedKey);
    expect(await tf(rotated, policy)).toEqual(failure('invalid_token')); // inside the cooldown: no refetch
    expect(certs).toHaveBeenCalledTimes(1);

    vi.setSystemTime(NOW * 1000 + 2500);
    expect(await tf(await jwt(TODOFY_OWNER, {}, { kid: 'rotated-key' }, rotatedKey), policy)).toEqual(OK_TF);
    expect(await tf(await jwt(TODOFY_OWNER), policy)).toEqual(OK_TF);
    expect(await tf(await jwt(TODOFY_OWNER, {}, { kid: 'unknown-key' }), policy)).toEqual(failure('invalid_token'));
    expect(certs).toHaveBeenCalledTimes(2);

    vi.setSystemTime(NOW * 1000 + 3_603_000);
    expect(await tf(await jwt(TODOFY_OWNER), policy)).toEqual(OK_TF); // the hour-long cache expired
    expect(certs).toHaveBeenCalledTimes(3);
  });

  it('applies Mail Hero’s 10 minute TTL and 30 s cooldown', async () => {
    expect(await mh(await jwt(MAIL_HERO_OWNER))).toEqual(OK_MH);
    vi.setSystemTime(NOW * 1000 + 29_999);
    expect(await mh(await jwt(MAIL_HERO_OWNER, {}, { kid: 'new' }))).toEqual(failure('invalid_token'));
    expect(certs).toHaveBeenCalledTimes(1);
    vi.setSystemTime(NOW * 1000 + 30_000);
    expect(await mh(await jwt(MAIL_HERO_OWNER, {}, { kid: 'new' }))).toEqual(failure('invalid_token'));
    expect(certs).toHaveBeenCalledTimes(2);
    vi.setSystemTime(NOW * 1000 + 30_000 + 599_999);
    expect(await mh(await jwt(MAIL_HERO_OWNER))).toEqual(OK_MH);
    expect(certs).toHaveBeenCalledTimes(2);
    vi.setSystemTime(NOW * 1000 + 30_000 + 600_000);
    expect(await mh(await jwt(MAIL_HERO_OWNER))).toEqual(OK_MH);
    expect(certs).toHaveBeenCalledTimes(3);
  });

  it('uses the defaults (10 min / 60 s) when the policy gives none', async () => {
    const policy = mailHeroPolicy({ jwks: {} });
    expect(await mh(await jwt(MAIL_HERO_OWNER), policy)).toEqual(OK_MH);
    vi.setSystemTime(NOW * 1000 + 59_999);
    expect(await mh(await jwt(MAIL_HERO_OWNER, {}, { kid: 'new' }), policy)).toEqual(failure('invalid_token'));
    expect(certs).toHaveBeenCalledTimes(1);
    vi.setSystemTime(NOW * 1000 + 60_000);
    expect(await mh(await jwt(MAIL_HERO_OWNER, {}, { kid: 'new' }), policy)).toEqual(failure('invalid_token'));
    expect(certs).toHaveBeenCalledTimes(2);
    vi.setSystemTime(NOW * 1000 + 660_000);
    expect(await mh(await jwt(MAIL_HERO_OWNER), policy)).toEqual(OK_MH);
    expect(certs).toHaveBeenCalledTimes(3);
  });

  it('keeps the old key set when a refetch fails, and has no stale fallback after the TTL', async () => {
    expect(await mh(await jwt(MAIL_HERO_OWNER))).toEqual(OK_MH);
    vi.setSystemTime(NOW * 1000 + 31_000);
    certs.mockImplementationOnce(() => Promise.resolve(new Response('down', { status: 500 })));
    expect(await mh(await jwt(MAIL_HERO_OWNER, {}, { kid: 'new' }))).toEqual(failure('keys_unavailable'));
    expect(await mh(await jwt(MAIL_HERO_OWNER))).toEqual(OK_MH); // still cached
    expect(certs).toHaveBeenCalledTimes(2);
    vi.setSystemTime(NOW * 1000 + 600_000);
    certs.mockImplementationOnce(() => Promise.reject(new Error('down')));
    expect(await mh(await jwt(MAIL_HERO_OWNER))).toEqual(failure('keys_unavailable'));
  });

  it('fetches certs independently on concurrent misses so an unsettled request cannot block or poison later ones', async () => {
    let releaseFirst: () => void = () => undefined;
    const stalled = new Promise<Response>((resolve) => {
      releaseFirst = () => {
        resolve(Response.json({ keys: jwks }));
      };
    });
    certs.mockImplementationOnce(() => stalled);
    const token = await jwt(MAIL_HERO_OWNER);
    const first = mh(token);
    await vi.waitFor(() => {
      expect(certs).toHaveBeenCalledTimes(1);
    });
    // While the first request's fetch is still pending (or dropped in workerd), later callers fetch in their own context.
    expect(await mh(token)).toEqual(OK_MH);
    expect(certs).toHaveBeenCalledTimes(2);
    // Once cached, subsequent verifications reuse the resolved key set without fetching again.
    expect(await mh(token)).toEqual(OK_MH);
    expect(certs).toHaveBeenCalledTimes(2);
    releaseFirst();
    expect(await first).toEqual(OK_MH);
  });

  it('keeps keys for a day at most, the longest TTL a policy may ask for', async () => {
    const policy = mailHeroPolicy({ jwks: { ttlMs: 86_400_000, refreshCooldownMs: 86_400_000 } });
    const later = { iat: NOW + 86_300, nbf: NOW + 86_300, exp: NOW + 86_500 };
    expect(await mh(await jwt(MAIL_HERO_OWNER), policy)).toEqual(OK_MH);
    vi.setSystemTime(NOW * 1000 + 86_399_999);
    expect(await mh(await jwt(MAIL_HERO_OWNER, later), policy)).toEqual(OK_MH);
    expect(certs).toHaveBeenCalledTimes(1);
    vi.setSystemTime(NOW * 1000 + 86_400_000);
    expect(await mh(await jwt(MAIL_HERO_OWNER, later), policy)).toEqual(OK_MH);
    expect(certs).toHaveBeenCalledTimes(2);
  });

  it('holds the keys of eight issuers and drops the first one for a ninth', async () => {
    const team = (n: number) => `https://team-${String(n)}.cloudflareaccess.com`;
    const visit = async (n: number) =>
      mh(await jwt(MAIL_HERO_OWNER, { iss: team(n) }), mailHeroPolicy({ issuer: team(n) }));
    for (let n = 1; n <= 8; n++) expect(await visit(n)).toEqual(OK_MH);
    for (let n = 1; n <= 8; n++) expect(await visit(n)).toEqual(OK_MH);
    expect(certs).toHaveBeenCalledTimes(8);
    expect(await visit(9)).toEqual(OK_MH);
    for (let n = 2; n <= 9; n++) expect(await visit(n)).toEqual(OK_MH);
    expect(certs).toHaveBeenCalledTimes(9);
    expect(await visit(1)).toEqual(OK_MH);
    expect(certs).toHaveBeenCalledTimes(10);
  });

  it('keeps one cache per verifier and per issuer', async () => {
    const other = createAccessVerifier({ fetch: certs });
    expect(await mh(await jwt(MAIL_HERO_OWNER))).toEqual(OK_MH);
    expect(await other.verify(withToken(await jwt(MAIL_HERO_OWNER)), mailHeroPolicy())).toEqual(OK_MH);
    expect(certs).toHaveBeenCalledTimes(2);

    const second = 'https://second-team.cloudflareaccess.com';
    expect(await mh(await jwt(MAIL_HERO_OWNER, { iss: second }), mailHeroPolicy({ issuer: second }))).toEqual(OK_MH);
    expect(certs).toHaveBeenCalledTimes(3);
    expect(certs.mock.calls[2]?.[0]).toBe(`${second}/cdn-cgi/access/certs`);
    // A token from the second issuer does not verify under the first issuer's policy.
    expect(await mh(await jwt(MAIL_HERO_OWNER, { iss: second }))).toEqual(failure('invalid_token'));
  });
});
