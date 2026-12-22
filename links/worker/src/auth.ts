/**
 * The links app's login: the owner-app preset of packages/edge-auth (its SPEC §5.4), Cloudflare Access for the owner and
 * Origin, a custom CSRF header and JSON media type for every mutation.
 *
 * Two places ask for the owner. Under /_/ (the launcher and its API, behind the path-scoped Access application)
 * every request must be the owner. On a short link (/<key>, outside the Access application) a request is the
 * owner only when it carries an Access token that verifies (the CF_Authorization cookie Access set for this host,
 * or the header); any failure there just makes it anonymous, so a private link answers like an unknown key.
 */
import { ACCESS_TOKEN_COOKIE, ACCESS_TOKEN_HEADER, createOwnerAppAuth, readCookie } from '@ziyixi/edge-auth';
import { publicHost, type Env } from './env.ts';

/** One verifier per isolate: it caches the issuer's signing keys. */
export const login = createOwnerAppAuth<Env>(publicHost);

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
  return (await login.authenticate(request, env)).ok;
}
