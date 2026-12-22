/**
 * money's adapter of packages/edge-auth: Cloudflare Access for the owner on every path but /health, and Origin, the
 * custom CSRF header and the JSON media type for every mutation.
 */
import { createOwnerAppAuth, type OwnerAuthentication } from '@ziyixi/edge-auth';
import type { Env } from './env.ts';

/** One verifier per isolate: it caches the issuer's signing keys. */
const owner = createOwnerAppAuth<Env>((env) => env.PUBLIC_HOST || null);
export const authenticate: (request: Request, env: Env) => Promise<OwnerAuthentication> = owner.authenticate;
export const checkCsrf: (request: Request, env: Env, bypassed: boolean) => Promise<'ok' | 'failed'> = owner.checkCsrf;

/** A request from nowhere, without a login: the verifier answers it from the settings alone, with no network. */
const NO_LOGIN = 'https://money.invalid/';

/**
 * Whether an owner request can be verified at all (Ops reads it, ops.ts): only complete settings answer a request
 * without a login `missing_token`. Incomplete ones are `not_configured`, and a dev bypass outside loopback
 * `dev_bypass_refused`; either turns every owner request into UNAVAILABLE.
 */
export async function ownerAuthConfigured(env: Env): Promise<boolean> {
  const result = await owner.authenticate(new Request(NO_LOGIN), env);
  return !result.ok && result.failure === 'missing_token';
}
