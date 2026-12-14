/**
 * The owner's HTTP surface: edge-auth's owner-app preset verifies the Access login first (the rules the owner apps
 * share), then the library site answers from the built assets (../../web, `[assets]` in ../../wrangler.toml). It has
 * no API and keeps no data: every page is static, read-only and the same for every request.
 */
import { withShellApps } from '@ziyixi/ui-shell/inject';
import { accessRelogin, createOwnerAppAuth, STRICT_CSP, withPrivateHeaders } from '@ziyixi/edge-auth';
import type { Env } from './env.ts';

/** One verifier per isolate: it caches the issuer's signing keys. */
const owner = createOwnerAppAuth<Env>((env) => env.PUBLIC_HOST || null);

/** A request from nowhere, without a login: the verifier answers it from the settings alone, with no network. */
const NO_LOGIN = 'https://ui.invalid/';

/**
 * Whether an owner request can be verified at all (Ops reads it, ops.ts): only complete settings answer a request
 * without a login `missing_token`. Incomplete ones are `not_configured`, and a dev bypass outside loopback
 * `dev_bypass_refused`; either turns every owner request into UNAVAILABLE.
 */
export async function ownerAuthConfigured(env: Env): Promise<boolean> {
  const result = await owner.authenticate(new Request(NO_LOGIN), env);
  return !result.ok && result.failure === 'missing_token';
}

function text(status: number, body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', ...headers } });
}

export async function handleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const id = crypto.randomUUID();
  const result = await owner.authenticate(request, env);
  // Only the local development bypass (loopback http, DEV_AUTH_BYPASS) answers another origin than the public host.
  if (!(result.ok && result.bypassed) && (url.protocol !== 'https:' || url.host !== env.PUBLIC_HOST)) {
    return text(404, 'Not found');
  }
  if (!result.ok) {
    // A page load Access let through but this check refused: Access logs in again (edge-auth SPEC.md §5.6).
    const relogin = accessRelogin(request, result, id);
    if (relogin !== null) return withPrivateHeaders(relogin);
    const unavailable = ['keys_unavailable', 'not_configured', 'dev_bypass_refused'].includes(result.failure);
    // One line per refusal: its ID and reason, never a path, query or token.
    console.log(
      JSON.stringify({
        event: 'ui_refused',
        request_id: id,
        reason: unavailable ? 'UNAVAILABLE' : 'UNAUTHORIZED',
      }),
    );
    return withPrivateHeaders(unavailable ? text(503, 'Unavailable') : text(401, 'Unauthorized'));
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return withPrivateHeaders(text(405, 'Method not allowed', { allow: 'GET, HEAD' }));
  }
  // The single-page site: an unknown path answers index.html (not_found_handling), the router reads the hash.
  return withPrivateHeaders(await withShellApps(await env.ASSETS.fetch(request), env.SHELL), { csp: STRICT_CSP });
}
