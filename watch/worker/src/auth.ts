/**
 * The watch app's adapter of packages/edge-auth (its SPEC §5.4: the dashboard's and the links app's
 * parameters): Cloudflare Access for the owner on every path but /health, and Origin, a custom CSRF header and JSON media type for every mutation.
 */
import { createOwnerAppAuth, type OwnerAuthentication } from '@ziyixi/edge-auth';
import { publicHost, type Env } from './env.ts';

/** One verifier per isolate: it caches the issuer's signing keys (JWKS_TTL_MS). */
const owner = createOwnerAppAuth<Env>(publicHost);
export type Authenticated = OwnerAuthentication;
/** The owner of a request, or why not. */
export const authenticate: (request: Request, env: Env) => Promise<Authenticated> = owner.authenticate;
/** Require an allowed Origin, custom header and JSON media type before body parsing. */
export const checkCsrf: (request: Request, env: Env, bypassed: boolean) => Promise<'ok' | 'failed'> = owner.checkCsrf;
