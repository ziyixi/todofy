/**
 * The links app's adapter of packages/edge-auth (its SPEC §5.4; the dashboard's parameters):
 * Cloudflare Access for the owner, and Origin, a custom CSRF header and JSON media type for every mutation.
 *
 * Two places ask for the owner. Under /_/ (the launcher and its API, behind the path-scoped Access application)
 * every request must be the owner. On a short link (/<key>, outside the Access application) a request is the
 * owner only when it carries an Access token that verifies (the CF_Authorization cookie Access set for this host,
 * or the header); any failure there just makes it anonymous, so a private link answers like an unknown key.
 */
import {
  ACCESS_TOKEN_COOKIE,
  ACCESS_TOKEN_HEADER,
  createAccessVerifier,
  OWNER_APP_JWKS_REFRESH_COOLDOWN_MS,
  OWNER_APP_JWKS_TTL_MS,
  OWNER_APP_NBF_LEEWAY_SECONDS,
  ownerAppOrigins,
  ownerAppPolicy,
  readCookie,
  verifyCsrf,
  type AccessPolicy,
  type OwnerAuthentication,
} from '@ziyixi/edge-auth';
import { publicHost, type Env } from './env.ts';

// The owner-app preset of packages/edge-auth (SPEC §5.4, the dashboard's parameters).
export const JWKS_TTL_MS = OWNER_APP_JWKS_TTL_MS;
export const JWKS_REFRESH_COOLDOWN_MS = OWNER_APP_JWKS_REFRESH_COOLDOWN_MS;
export const NBF_LEEWAY_SECONDS = OWNER_APP_NBF_LEEWAY_SECONDS;

/** One verifier per isolate: it caches the issuer's signing keys (JWKS_TTL_MS). */
const verifier = createAccessVerifier();

export const accessPolicy: (env: Env) => AccessPolicy = ownerAppPolicy;

export type Authenticated = OwnerAuthentication;

/** The owner of a request under /_/, or why not (the caller maps the failure to its answer). */
export async function authenticate(request: Request, env: Env): Promise<Authenticated> {
  const result = await verifier.verify(request, accessPolicy(env));
  return result.ok
    ? { ok: true, owner: result.owner, bypassed: result.bypassed }
    : { ok: false, failure: result.failure, detail: result.detail };
}

/** Whether a request carries an Access token at all (a non-empty header, or the cookie). */
export function hasAccessToken(request: Request): boolean {
  return (
    (request.headers.get(ACCESS_TOKEN_HEADER) ?? '').trim() !== '' ||
    readCookie(request, ACCESS_TOKEN_COOKIE, 'last') !== null
  );
}

/**
 * Whether a short-link request is the owner's: only a request with an Access token is checked (an anonymous one
 * costs no verification and no key fetch), and any failure (no such login, an expired token, the keys unavailable,
 * the Access settings incomplete) reads as anonymous. Under the local dev bypass any token counts.
 */
export async function isOwner(request: Request, env: Env): Promise<boolean> {
  if (!hasAccessToken(request)) return false;
  return (await verifier.verify(request, accessPolicy(env))).ok;
}

/** The origins a mutation may come from: the public host, plus the request's own when the dev bypass let it in. */
export function allowedOrigins(env: Env, url: URL, bypassed: boolean): string[] {
  return ownerAppOrigins(publicHost(env), url, bypassed);
}

/** Require an allowed Origin, custom header and JSON media type before body parsing. */
export async function checkCsrf(request: Request, env: Env, bypassed: boolean): Promise<'ok' | 'failed'> {
  const result = await verifyCsrf(request, { allowedOrigins: allowedOrigins(env, new URL(request.url), bypassed) });
  return result.ok ? 'ok' : 'failed';
}
