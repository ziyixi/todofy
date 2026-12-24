/**
 * Cloudflare Access JWT verification: RS256 only, via Web Crypto, with the issuer's signing keys
 * fetched from `<issuer>/cdn-cgi/access/certs` and cached per verifier (one per isolate).
 *
 * `verify` never throws. It returns the canonical owner, or a typed failure the app maps to its own
 * status, code and message. Every behaviour an app can observe is a policy parameter (SPEC.md §4);
 * everything else is the stricter of the two apps' former rules.
 */
import { base64UrlDecode, decodeJsonSegment, isJsonObject, nowSeconds, utf8, type JsonObject } from './bytes.ts';
import { readCookie } from './cookies.ts';

export type AccessFailure =
  /** issuer, audience, owner, aliases or a numeric policy value invalid (checked before the token) */
  | 'not_configured'
  /** devBypass.enabled, and the request is not local */
  | 'dev_bypass_refused'
  /** no token, an empty token, or one longer than ACCESS_MAX_TOKEN_CHARS */
  | 'missing_token'
  /** shape, header, unknown kid, signature, claims, or not the owner */
  | 'invalid_token'
  /** the certs fetch failed: network error, timeout, a status other than 200, or a body that is not JSON */
  | 'keys_unavailable';

/**
 * Which check refused a `missing_token` or `invalid_token` (SPEC.md §5.1): for the app's log line and the re-login
 * page, never for a decision (every detail of one failure is answered alike).
 */
export type AccessFailureDetail =
  /** missing_token: no header and no cookie, or an empty one */
  | 'no_token'
  /** missing_token: longer than ACCESS_MAX_TOKEN_CHARS */
  | 'oversize'
  /** not three base64url JSON parts, or the header's alg, kid or crit */
  | 'malformed'
  /** a kid the issuer's certs do not list */
  | 'unknown_key'
  | 'signature'
  | 'issuer'
  | 'audience'
  /** exp at or before now */
  | 'expired'
  /** iat 60 s or more ahead, or nbf beyond the leeway */
  | 'not_yet_valid'
  /** exp or iat missing or not finite, nbf not finite, or sub not a string */
  | 'claims'
  /** a verified login of someone else, or a service token the app does not list */
  | 'not_owner';

export type AccessResult =
  | {
      readonly ok: true;
      readonly owner: string;
      readonly bypassed: boolean;
      /** Present only when an Access service token listed in `serviceTokens` authenticated: its `common_name`. */
      readonly serviceToken?: string;
    }
  | {
      readonly ok: false;
      readonly failure: AccessFailure;
      /** Present only for missing_token and invalid_token (absent when an unexpected exception refused the token). */
      readonly detail?: AccessFailureDetail;
    };

export interface DevBypassPolicy {
  /** The app's own flag rule (for example DEV_AUTH_BYPASS === 'true'). */
  readonly enabled: boolean;
  /**
   * Which request is local, the only rule there is: an http: request URL whose hostname is localhost, 127.0.0.1 or
   * [::1], and no `cf-ray` (which a request through Cloudflare's edge carries).
   */
  readonly hosts: 'loopback-http';
  /** The owner returned for a bypassed request. */
  readonly principal: string;
  /** Enabled but not local, the only answer there is: `dev_bypass_refused`, whatever token the request carries. */
  readonly whenNotLocal: 'refuse';
}

export interface AccessPolicy {
  /** Raw configuration values; the package trims and validates them and fails closed. */
  readonly issuer: string | undefined;
  readonly audience: string | undefined;
  readonly owner: string | undefined;
  /** Comma-separated verified logins of the same owner; each maps to the canonical owner. */
  readonly aliases: string | undefined;
  /**
   * `exact`: case-sensitive, owner kept as configured. `case-insensitive`: owner, aliases and the token
   * email lowercased with `asciiLowerCase` (ASCII letters only). Either way every address must be
   * printable ASCII: a non-ASCII owner or alias is `not_configured`, a non-ASCII token email `invalid_token`.
   */
  readonly emailMatch: 'exact' | 'case-insensitive';
  /** Tolerance for `nbf` in the future, 0–300 seconds. */
  readonly nbfLeewaySeconds: number;
  readonly tokenSource: {
    /** A present but empty header: `missing`, or fall back to the cookie (`use-cookie`). */
    readonly emptyHeader: 'missing' | 'use-cookie';
    /** Which CF_Authorization cookie to use when several are sent. */
    readonly cookie: 'first' | 'last';
  };
  /** Key cache: max age (default 600,000 ms) and the minimum age before an unknown kid refetches (default 60,000 ms). */
  readonly jwks?: { readonly ttlMs?: number; readonly refreshCooldownMs?: number };
  readonly devBypass?: DevBypassPolicy;
  /**
   * `member` (default): `aud` is the audience or an array containing it. `exact`: `aud` is the audience
   * or a one-element array holding only it, so a token minted for several applications is refused. For
   * a Worker that serves several Access applications and must keep their tokens apart.
   */
  readonly audienceMatch?: 'member' | 'exact';
  /**
   * Comma-separated Access service-token client IDs (the token's `common_name`) accepted as the owner's
   * machine identity. Such a token carries no `email`; the result names it in `serviceToken`. Absent or
   * empty (the default): every token must carry the owner's or an alias's `email`. With no `owner` and no
   * `aliases` the policy is machine-only: it accepts these tokens alone and the result's `owner` is ''.
   */
  readonly serviceTokens?: string | undefined;
}

export interface AccessVerifier {
  verify(request: Request, policy: AccessPolicy): Promise<AccessResult>;
}

export interface AccessVerifierOptions {
  /** Default: `globalThis.fetch`, looked up at call time (tests may stub it after import). */
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

export const ACCESS_MAX_TOKEN_CHARS = 16_000;
export const ACCESS_MAX_ALIASES = 8;
export const ACCESS_MAX_ALIASES_CHARS = 2048;
export const ACCESS_MAX_SERVICE_TOKENS = 8;
export const ACCESS_TOKEN_HEADER = 'cf-access-jwt-assertion';
export const ACCESS_TOKEN_COOKIE = 'CF_Authorization';

const ACCESS_ISSUER = /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/**
 * Owner, aliases and the token's `email` must be printable ASCII. Unicode case folding maps some
 * non-ASCII characters onto ASCII letters (U+212A KELVIN SIGN lowercases to `k`), so a different
 * identity could otherwise fold onto the owner.
 */
const ASCII_EMAIL = /^[\x21-\x7e]+$/;
/** An Access service token's client ID as it appears in `common_name`. */
const SERVICE_TOKEN_ID = /^[A-Za-z0-9._-]{1,128}$/;
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);
const RS256 = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } as const;
const IAT_SKEW_SECONDS = 60;
const MAX_NBF_LEEWAY_SECONDS = 300;
const MAX_JWKS_MS = 86_400_000;
const DEFAULT_TTL_MS = 600_000;
const DEFAULT_COOLDOWN_MS = 60_000;
const CERTS_TIMEOUT_MS = 5_000;
const MAX_CERTS_CHARS = 1_000_000;
/** Only the first members of `keys` are considered (Access publishes two or three). */
const MAX_JWKS_MEMBERS = 16;
const MIN_MODULUS_BITS = 2048;
const MAX_CACHED_ISSUERS = 8;

interface Config {
  readonly issuer: string;
  readonly audience: string;
  readonly owner: string;
  readonly emails: ReadonlySet<string>;
  readonly caseInsensitive: boolean;
  readonly exactAudience: boolean;
  readonly serviceTokens: ReadonlySet<string>;
  readonly nbfLeeway: number;
  readonly ttlMs: number;
  readonly cooldownMs: number;
}

interface KeySet {
  readonly fetchedAt: number;
  readonly keys: ReadonlyMap<string, CryptoKey>;
}

const fail = (failure: AccessFailure, detail?: AccessFailureDetail): AccessResult =>
  detail === undefined ? { ok: false, failure } : { ok: false, failure, detail };

/**
 * ASCII-only lowercasing: `A`–`Z` become `a`–`z` and every other code unit is kept. Unlike
 * `String.prototype.toLowerCase` it never turns a non-ASCII character into an ASCII one. Apps use
 * it for any principal they derive themselves (such as a dev-bypass owner) so it stays identical
 * to the owner `verify` returns under `emailMatch: 'case-insensitive'`.
 */
export function asciiLowerCase(value: string): string {
  return value.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

const validEmail = (email: string): boolean => ASCII_EMAIL.test(email) && EMAIL.test(email);

function requestUrl(request: Request): URL | null {
  try {
    return new URL(request.url);
  } catch {
    return null;
  }
}

/**
 * The package's own invariant, whatever the app's flag says. `hosts` is re-checked as a plain value: an app may build
 * its policy from untyped configuration, and an unknown value must never bypass.
 */
function isLocal(request: Request, hosts: unknown): boolean {
  if (hosts !== 'loopback-http' || request.headers.has('cf-ray')) return false;
  const url = requestUrl(request);
  return url !== null && url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
}

function inRange(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * The policy as validation reads it: an app may build its AccessPolicy from env or untyped JSON, so no field is trusted
 * to hold the type it declares until normaliseConfig has checked it.
 */
interface UncheckedPolicy {
  readonly issuer?: unknown;
  readonly audience?: unknown;
  readonly owner?: unknown;
  readonly aliases?: unknown;
  readonly emailMatch?: unknown;
  readonly nbfLeewaySeconds?: unknown;
  readonly tokenSource?: { readonly emptyHeader?: unknown; readonly cookie?: unknown } | null;
  readonly jwks?: { readonly ttlMs?: unknown; readonly refreshCooldownMs?: unknown } | null;
  readonly audienceMatch?: unknown;
  readonly serviceTokens?: unknown;
}

/** A comma-separated list of at most `maxChars` characters, each item mapped and the empty ones dropped. */
function commaList(value: unknown, maxChars: number, item: (raw: string) => string): string[] | null {
  const raw = trimmed(value);
  if (raw.length > maxChars) return null;
  return raw
    .split(',')
    .map((part) => item(part.trim()))
    .filter((part) => part !== '');
}

function checkedIssuer(policy: UncheckedPolicy): string | null {
  const issuer = trimmed(policy.issuer).replace(/\/+$/, '');
  return ACCESS_ISSUER.test(issuer) ? issuer : null;
}

interface Timings {
  readonly nbfLeeway: number;
  readonly ttlMs: number;
  readonly cooldownMs: number;
}

function checkedTimings(policy: UncheckedPolicy): Timings | null {
  const nbfLeeway = policy.nbfLeewaySeconds;
  const ttlMs = policy.jwks?.ttlMs ?? DEFAULT_TTL_MS;
  const cooldownMs = policy.jwks?.refreshCooldownMs ?? DEFAULT_COOLDOWN_MS;
  if (!inRange(nbfLeeway, MAX_NBF_LEEWAY_SECONDS) || !inRange(ttlMs, MAX_JWKS_MS) || !inRange(cooldownMs, MAX_JWKS_MS))
    return null;
  return { nbfLeeway, ttlMs, cooldownMs };
}

function validTokenSource(source: UncheckedPolicy['tokenSource']): boolean {
  const { emptyHeader, cookie } = source ?? {};
  return (emptyHeader === 'missing' || emptyHeader === 'use-cookie') && (cookie === 'first' || cookie === 'last');
}

function checkedAliases(policy: UncheckedPolicy, fold: (email: string) => string): string[] | null {
  const aliases = commaList(policy.aliases, ACCESS_MAX_ALIASES_CHARS, fold);
  if (aliases === null || aliases.length > ACCESS_MAX_ALIASES || !aliases.every(validEmail)) return null;
  return aliases;
}

function checkedServiceTokens(policy: UncheckedPolicy): string[] | null {
  const tokens = commaList(policy.serviceTokens, ACCESS_MAX_ALIASES_CHARS, (id) => id);
  if (tokens === null || tokens.length > ACCESS_MAX_SERVICE_TOKENS || !tokens.every((id) => SERVICE_TOKEN_ID.test(id)))
    return null;
  return tokens;
}

/** Whether the matching parameters, which an app writes in its code, hold values this module knows. */
function validParameters(policy: UncheckedPolicy): boolean {
  const emailMatch = policy.emailMatch === 'case-insensitive' || policy.emailMatch === 'exact';
  const audienceMatch = policy.audienceMatch ?? 'member';
  return (
    emailMatch && validTokenSource(policy.tokenSource) && (audienceMatch === 'member' || audienceMatch === 'exact')
  );
}

/**
 * What can be wrong with a policy, `not_configured` to a request: a setting that is missing or malformed, by its field,
 * or `policy`, the parameters an app writes in its code.
 */
export type AccessPolicyProblem = 'issuer' | 'audience' | 'owner' | 'aliases' | 'service_tokens' | 'policy';

/** The policy's settings, normalised, or everything that is wrong with them. */
function normaliseConfig(policy: UncheckedPolicy): Config | readonly AccessPolicyProblem[] {
  const caseInsensitive = policy.emailMatch === 'case-insensitive';
  const fold = (email: string): string => (caseInsensitive ? asciiLowerCase(email) : email);

  const issuer = checkedIssuer(policy);
  const audience = trimmed(policy.audience);
  const owner = fold(trimmed(policy.owner));
  const aliases = checkedAliases(policy, fold);
  const timings = checkedTimings(policy);
  const serviceTokens = checkedServiceTokens(policy);
  // A machine-only policy (no owner, no aliases, at least one service token) accepts only those tokens.
  const machineOnly = owner === '' && aliases?.length === 0 && serviceTokens !== null && serviceTokens.length > 0;
  const checks: readonly (readonly [AccessPolicyProblem, boolean])[] = [
    ['issuer', issuer !== null],
    ['audience', audience !== ''],
    ['owner', machineOnly || validEmail(owner)],
    ['aliases', aliases !== null],
    ['service_tokens', serviceTokens !== null],
    ['policy', timings !== null && validParameters(policy)],
  ];
  const problems = checks.filter(([, valid]) => !valid).map(([field]) => field);
  if (issuer === null || aliases === null || timings === null || serviceTokens === null || problems.length > 0)
    return problems;

  return {
    issuer,
    audience,
    owner,
    emails: new Set(machineOnly ? [] : [owner, ...aliases]),
    caseInsensitive,
    exactAudience: policy.audienceMatch === 'exact',
    serviceTokens: new Set(serviceTokens),
    ...timings,
  };
}

/** normaliseConfig for a policy that may be anything: one it cannot read is not a policy. */
function configOf(policy: AccessPolicy): Config | readonly AccessPolicyProblem[] {
  try {
    return normaliseConfig(policy);
  } catch {
    return ['policy'];
  }
}

/** What of a policy keeps every request from being verified (`not_configured`), by field; none when it is complete. */
export function accessPolicyProblems(policy: AccessPolicy): readonly AccessPolicyProblem[] {
  const config = configOf(policy);
  return 'issuer' in config ? [] : config;
}

/** The request's token, or why there is none to verify. */
type TokenRead = { readonly token: string } | { readonly missing: 'no_token' | 'oversize' };

function readToken(request: Request, source: AccessPolicy['tokenSource']): TokenRead {
  const header = request.headers.get(ACCESS_TOKEN_HEADER);
  const token =
    header !== null && (header !== '' || source.emptyHeader === 'missing')
      ? header
      : readCookie(request, ACCESS_TOKEN_COOKIE, source.cookie);
  if (!token) return { missing: 'no_token' };
  return token.length > ACCESS_MAX_TOKEN_CHARS ? { missing: 'oversize' } : { token };
}

interface ParsedToken {
  readonly kid: string;
  readonly claims: JsonObject;
  readonly signature: Uint8Array<ArrayBuffer>;
  readonly signed: Uint8Array<ArrayBuffer>;
}

function parseToken(token: string): ParsedToken | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerPart = '', payloadPart = '', signaturePart = ''] = parts;
  const header = decodeJsonSegment(headerPart);
  const claims = decodeJsonSegment(payloadPart);
  const signature = base64UrlDecode(signaturePart);
  if (!isJsonObject(header) || !isJsonObject(claims) || signature === null) return null;
  // RS256 is the only algorithm; no `crit` extension is understood, so any `crit` is refused.
  if (header.alg !== 'RS256' || Object.hasOwn(header, 'crit')) return null;
  if (typeof header.kid !== 'string' || header.kid === '') return null;
  return { kid: header.kid, claims, signature, signed: utf8(`${headerPart}.${payloadPart}`) };
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function audienceValid(aud: unknown, config: Config): boolean {
  if (typeof aud === 'string') return aud === config.audience;
  if (!Array.isArray(aud)) return false;
  return config.exactAudience ? aud.length === 1 && aud[0] === config.audience : aud.includes(config.audience);
}

/** The first time or audience claim that refuses the token, or null (SPEC.md §2 "Claims"). */
function claimsProblem(claims: JsonObject, config: Config): AccessFailureDetail | null {
  const now = nowSeconds();
  const { aud, exp, iat, nbf } = claims;
  if (claims.iss !== config.issuer) return 'issuer';
  if (!audienceValid(aud, config)) return 'audience';
  if (!finite(exp) || !finite(iat)) return 'claims';
  if (exp <= now) return 'expired';
  if (iat >= now + IAT_SKEW_SECONDS) return 'not_yet_valid';
  if (Object.hasOwn(claims, 'nbf')) {
    if (!finite(nbf)) return 'claims';
    if (nbf > now + config.nbfLeeway) return 'not_yet_valid';
  }
  // An application token says `type: "app"` or nothing; a team-wide `org` token never opens an application (#40).
  if (claims.type === 'org') return 'claims';
  return null;
}

/** Who the token identifies: the owner (`'owner'`), a listed service token (its client ID), or why nobody. */
function identity(
  claims: JsonObject,
  config: Config,
): 'owner' | { readonly serviceToken: string } | AccessFailureDetail {
  const problem = claimsProblem(claims, config);
  if (problem !== null) return problem;
  const { sub, email } = claims;
  if (Object.hasOwn(claims, 'email')) {
    if (typeof sub !== 'string' || sub === '') return 'claims';
    const owner =
      typeof email === 'string' &&
      ASCII_EMAIL.test(email) &&
      config.emails.has(config.caseInsensitive ? asciiLowerCase(email) : email);
    return owner ? 'owner' : 'not_owner';
  }
  // A service token carries no email; Access sets `common_name` to its client ID and `sub` to "".
  const name = claims.common_name;
  if (config.serviceTokens.size === 0 || typeof name !== 'string' || !config.serviceTokens.has(name))
    return 'not_owner';
  if (Object.hasOwn(claims, 'sub') && typeof sub !== 'string') return 'claims';
  return { serviceToken: name };
}

/** A JWK member that may be imported: RSA, a kid, and nothing restricting it away from RS256 verification. */
function usableJwk(jwk: JsonObject): jwk is JsonObject & { kid: string; n: string; e: string } {
  const ops = jwk.key_ops;
  return (
    jwk.kty === 'RSA' &&
    typeof jwk.kid === 'string' &&
    jwk.kid !== '' &&
    (jwk.use === undefined || jwk.use === 'sig') &&
    (jwk.alg === undefined || jwk.alg === 'RS256') &&
    (ops === undefined || (Array.isArray(ops) && ops.includes('verify'))) &&
    typeof jwk.n === 'string' &&
    typeof jwk.e === 'string'
  );
}

async function importJwk(jwk: { n: string; e: string }): Promise<CryptoKey | null> {
  try {
    const key = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: jwk.n, e: jwk.e }, RS256, false, ['verify']);
    const bits = (key.algorithm as { modulusLength?: unknown }).modulusLength;
    return typeof bits === 'number' && bits >= MIN_MODULUS_BITS ? key : null;
  } catch {
    return null;
  }
}

/** The usable keys of a certs document. A kid listed more than once is dropped entirely (fail closed). */
async function keysFromCerts(body: unknown): Promise<Map<string, CryptoKey>> {
  const members =
    isJsonObject(body) && Array.isArray(body.keys) ? (body.keys as unknown[]).slice(0, MAX_JWKS_MEMBERS) : [];
  const counts = new Map<string, number>();
  for (const member of members) {
    if (isJsonObject(member) && typeof member.kid === 'string')
      counts.set(member.kid, (counts.get(member.kid) ?? 0) + 1);
  }
  const keys = new Map<string, CryptoKey>();
  for (const member of members) {
    if (!isJsonObject(member) || !usableJwk(member) || counts.get(member.kid) !== 1) continue;
    const key = await importJwk(member);
    if (key !== null) keys.set(member.kid, key);
  }
  return keys;
}

/**
 * A verifier with its own key cache. Create one per app module (per isolate), not per request.
 * Only resolved key sets (plain timestamps and CryptoKeys) are cached across requests; each cache
 * miss fetches certs in its own request context so an ended/aborted request in workerd cannot
 * poison later requests with an unsettled cross-request promise.
 */
export function createAccessVerifier(options: AccessVerifierOptions = {}): AccessVerifier {
  const cache = new Map<string, KeySet>();

  async function download(issuer: string): Promise<KeySet | null> {
    let body: unknown;
    try {
      const fetcher = options.fetch ?? ((url: string, init: RequestInit) => globalThis.fetch(url, init));
      const response = await fetcher(`${issuer}/cdn-cgi/access/certs`, {
        method: 'GET',
        redirect: 'manual',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(CERTS_TIMEOUT_MS),
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        return null;
      }
      const text = await response.text();
      if (text.length > MAX_CERTS_CHARS) return null;
      body = JSON.parse(text);
    } catch {
      return null;
    }
    const set: KeySet = { fetchedAt: Date.now(), keys: await keysFromCerts(body) };
    const existing = cache.get(issuer);
    if (existing === undefined || existing.fetchedAt <= set.fetchedAt) {
      if (existing === undefined && cache.size >= MAX_CACHED_ISSUERS) {
        const oldest = cache.keys().next();
        if (!oldest.done) cache.delete(oldest.value);
      }
      cache.set(issuer, set);
    }
    return set;
  }

  /** The key for `kid`, null for an unknown kid, or 'unavailable' when the certs could not be fetched. */
  async function signingKey(config: Config, kid: string): Promise<CryptoKey | null | 'unavailable'> {
    const cached = cache.get(config.issuer);
    if (cached) {
      const age = Date.now() - cached.fetchedAt;
      if (age < config.ttlMs && (cached.keys.has(kid) || age < config.cooldownMs)) return cached.keys.get(kid) ?? null;
    }
    const fresh = await download(config.issuer);
    if (fresh === null) return 'unavailable';
    return fresh.keys.get(kid) ?? null;
  }

  async function verify(request: Request, policy: AccessPolicy): Promise<AccessResult> {
    const bypass = (policy as AccessPolicy | null | undefined)?.devBypass;
    if (bypass?.enabled === true) {
      if (isLocal(request, bypass.hosts)) {
        return typeof bypass.principal === 'string'
          ? { ok: true, owner: bypass.principal, bypassed: true }
          : fail('not_configured');
      }
      return fail('dev_bypass_refused');
    }

    const config = configOf(policy);
    if (!('issuer' in config)) return fail('not_configured');

    const read = readToken(request, policy.tokenSource);
    if ('missing' in read) return fail('missing_token', read.missing);
    const parsed = parseToken(read.token);
    if (parsed === null) return fail('invalid_token', 'malformed');

    const key = await signingKey(config, parsed.kid);
    if (key === 'unavailable') return fail('keys_unavailable');
    if (key === null) return fail('invalid_token', 'unknown_key');
    let valid: boolean;
    try {
      valid = await crypto.subtle.verify(RS256.name, key, parsed.signature, parsed.signed);
    } catch {
      valid = false;
    }
    if (!valid) return fail('invalid_token', 'signature');
    const who = identity(parsed.claims, config);
    if (who === 'owner') return { ok: true, owner: config.owner, bypassed: false };
    if (typeof who === 'string') return fail('invalid_token', who);
    return { ok: true, owner: config.owner, bypassed: false, serviceToken: who.serviceToken };
  }

  return {
    async verify(request, policy) {
      try {
        return await verify(request, policy);
      } catch {
        return fail('invalid_token');
      }
    },
  };
}
