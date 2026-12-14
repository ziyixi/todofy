/**
 * The Worker's HTTP surface (../../docs/design.md §8): the shared owner-app front door (`@ziyixi/worker-kit`, its module
 * comment has the full order) with Watch's pieces. The whole host is behind Cloudflare Access, and the Worker verifies
 * the owner's Access JWT itself on every path but /health:
 *
 * - /api/v1/*: WatchUiService (proto/watch/ui/v1). Every method but GET, HEAD and OPTIONS needs the same-origin Origin
 *   and the custom CSRF header and JSON media type, checked before the body is read; the request then goes to WatchState
 *   (state.ts), whose transcoder answers it, without the private API header (only the service entrypoint sets it). This
 *   handler stays thin (Workers Free: 10 ms of CPU): the JWT, the CSRF token and one call to the object;
 * - GET /api/csrf: static compatibility token `1`, without a cookie (transport, not part of the service);
 * - GET /health: the build, without data;
 * - POST /__dev/clock?now=<ms> and /__dev/step?now=<ms>: local development only (`wrangler dev` with DEV_AUTH_BYPASS and
 *   DEV_MANUAL_ALARMS, a loopback request) move WatchState's clock and run a scheduler pass, so the UI can be tried
 *   against synthetic sites without waiting hours; production never sets either variable, so these paths are the UI's
 *   there;
 * - everything else (GET and HEAD): the UI's static files, `/new` (the add-from-phone page, `/new#u=<url>`: the
 *   fragment never reaches the server) included through the single-page fallback.
 *
 * Every response carries the private headers (no-store, nosniff, no referrer, never framed, the strict CSP). A refusal
 * is a google.rpc.Status body and one log line with the request ID, status and reason only, never a path or a URL.
 */
import { shellAssets } from '@ziyixi/ui-shell/inject';
import { createFrontDoor } from '@ziyixi/worker-kit';
import { authenticate, checkCsrf } from './auth.ts';
import { buildSha, PRIVATE_API_HEADER, REQUEST_ID_HEADER, WATCH_OBJECT, type Env } from './env.ts';
import { MAX_BODY_BYTES } from './limits.ts';
import { errorResponse, REASONS } from './reasons.ts';

export { newRequestId } from '@ziyixi/worker-kit';

export const API_PREFIX = '/api/v1/';

const watch = (env: Env) => env.WATCH.get(env.WATCH.idFromName(WATCH_OBJECT));

export const handleRequest = createFrontDoor<Env>({
  service: 'watch',
  build: buildSha,
  authenticate,
  checkCsrf,
  reasons: REASONS,
  errorResponse,
  api: {
    prefix: API_PREFIX,
    maxBodyBytes: MAX_BODY_BYTES,
    target: watch,
    requestIdHeader: REQUEST_ID_HEADER,
    dropHeaders: [PRIVATE_API_HEADER],
  },
  assets: (env) => shellAssets(env.ASSETS, env.SHELL),
  devClock: (env) => (env.DEV_MANUAL_ALARMS === 'true' ? watch(env) : null),
});
