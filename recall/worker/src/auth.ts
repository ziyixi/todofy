/**
 * recall's adapter of packages/edge-auth (its SPEC §5.4: mailsort's parameters): Cloudflare Access for the owner on
 * every path but /health and the machine routes, and Origin, a custom CSRF header and JSON media type (cookie
 * `recall_csrf`) for every mutation. A machine token never reaches this code, and an Access JWT never replaces a
 * machine token (machine.ts).
 */
import {
  createOwnerAppAuth,
  OWNER_APP_JWKS_REFRESH_COOLDOWN_MS,
  OWNER_APP_JWKS_TTL_MS,
  OWNER_APP_NBF_LEEWAY_SECONDS,
  ownerAppPolicy,
  type AccessPolicy,
  type OwnerAuthentication,
} from '@ziyixi/edge-auth';
import { publicHost, type Env } from './env.ts';

// The owner-app preset of packages/edge-auth (SPEC §5.4, the dashboard's parameters).
export const JWKS_TTL_MS = OWNER_APP_JWKS_TTL_MS;
export const JWKS_REFRESH_COOLDOWN_MS = OWNER_APP_JWKS_REFRESH_COOLDOWN_MS;
export const NBF_LEEWAY_SECONDS = OWNER_APP_NBF_LEEWAY_SECONDS;

/** One verifier per isolate: it caches the issuer's signing keys (JWKS_TTL_MS). */
const owner = createOwnerAppAuth<Env>(publicHost);

export const accessPolicy: (env: Env) => AccessPolicy = ownerAppPolicy;
export type Authenticated = OwnerAuthentication;
/** The owner of a request, or why not. */
export const authenticate: (request: Request, env: Env) => Promise<Authenticated> = owner.authenticate;
/** The origins a mutation may come from: the public host, plus the request's own when the dev bypass let it in. */
export const allowedOrigins: (env: Env, url: URL, bypassed: boolean) => string[] = owner.allowedOrigins;
/** Require an allowed Origin, custom header and JSON media type before body parsing. */
export const checkCsrf: (request: Request, env: Env, bypassed: boolean) => Promise<'ok' | 'failed'> = owner.checkCsrf;
